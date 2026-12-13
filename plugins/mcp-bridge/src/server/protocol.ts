import type {
  McpRegistryContract,
  McpToolExecutionContext,
  McpToolRegistration,
} from "@agentx/plugin-sdk";
import type { McpToolDescriptor } from "@agentx/protocol";
import {
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type McpPolicy,
} from "../schema.ts";
import { evaluateToolAccess } from "./policy.ts";
import {
  clampTimeout,
  formatRequestIdKey,
  isPlainRecord,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JSONRPC_SERVER_ERROR,
  type JsonRpcResponse,
  MCP_SERVER_INSTRUCTIONS,
  normalizeToolResult,
  raceWithAbort,
  rpcError,
  rpcResult,
  toMcpWireTool,
} from "./protocol-wire.ts";

export {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JSONRPC_SERVER_ERROR,
  type JsonRpcError,
  type JsonRpcResponse,
} from "./protocol-wire.ts";

export interface McpCallScope extends McpToolExecutionContext {
  projectPolicy?: McpPolicy | null;
  agentPolicy?: McpPolicy | null;
  timeoutMs?: number;
  /** Isolates `notifications/cancelled` requestId lookup per client session. */
  sessionId?: string;
}

export interface ResolvedLivePolicy {
  projectPolicy?: McpPolicy | null;
  agentPolicy?: McpPolicy | null;
  deniedReason?: string;
}

export interface McpProtocolServerOptions {
  mcp: McpRegistryContract;
  /** Optional provider for org/project-scoped tools (e.g. project-bound downstream MCP servers). */
  resolveScopedTools?: (
    scope: McpCallScope,
  ) => McpToolRegistration[] | Promise<McpToolRegistration[]>;
  /** Optional live policy reader invoked AFTER async tool lookup and right BEFORE execution. */
  resolveLivePolicy?: (scope: McpCallScope) => ResolvedLivePolicy;
  serverVersion?: string;
  defaultTimeoutMs?: number;
  maxConcurrentCalls?: number;
}

export class McpProtocolServer {
  private readonly mcp: McpRegistryContract;
  private readonly resolveScopedTools?: (
    scope: McpCallScope,
  ) => McpToolRegistration[] | Promise<McpToolRegistration[]>;
  private readonly resolveLivePolicy?: (scope: McpCallScope) => ResolvedLivePolicy;
  private readonly serverVersion: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxConcurrentCalls: number;
  private readonly inFlightByKey = new Map<string, AbortController>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private accepting = true;
  private anonymousCallSeq = 1;

  constructor(options: McpProtocolServerOptions) {
    this.mcp = options.mcp;
    this.resolveScopedTools = options.resolveScopedTools;
    this.resolveLivePolicy = options.resolveLivePolicy;
    this.serverVersion = options.serverVersion ?? "2.0.0";
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    this.maxConcurrentCalls = options.maxConcurrentCalls ?? 32;
  }

  get activeCallCount(): number {
    return this.inFlightPromises.size;
  }

  quiesce(): void {
    this.accepting = false;
  }

  cancelSession(sessionId: string, reason = "Session closed"): void {
    const prefix = `${sessionId}:`;
    for (const [key, controller] of this.inFlightByKey.entries()) {
      if (key.startsWith(prefix)) {
        controller.abort(new Error(reason));
        this.inFlightByKey.delete(key);
      }
    }
  }

  cancelAll(reason = "Server shutting down"): void {
    this.accepting = false;
    for (const controller of this.inFlightByKey.values()) {
      controller.abort(new Error(reason));
    }
    this.inFlightByKey.clear();
  }

  async drain(timeoutMs = 2_000): Promise<void> {
    this.accepting = false;
    if (this.inFlightPromises.size === 0) return;

    const all = Promise.allSettled(Array.from(this.inFlightPromises));
    if (timeoutMs <= 0) {
      this.cancelAll("Drain timeout exceeded");
      await Promise.race([all, new Promise<void>((r) => setTimeout(r, 25))]);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        all,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.cancelAll("Drain timeout exceeded");
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (this.inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.inFlightPromises)),
        new Promise<void>((r) => setTimeout(r, 50)),
      ]);
    }
  }

  async handleRawJson(raw: string, scope: McpCallScope = {}): Promise<JsonRpcResponse | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return rpcError(null, JSONRPC_PARSE_ERROR, "Parse error");
    }
    return this.handleMessage(parsed, scope);
  }

  async handleMessage(msg: unknown, scope: McpCallScope = {}): Promise<JsonRpcResponse | null> {
    if (!isPlainRecord(msg)) {
      return rpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request");
    }

    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
    const rawId = msg.id;
    const validId =
      rawId === null ||
      typeof rawId === "string" ||
      (typeof rawId === "number" && Number.isFinite(rawId));
    const validVersionAndMethod =
      msg.jsonrpc === "2.0" && typeof msg.method === "string" && msg.method.length > 0;

    // Validate JSON-RPC 2.0 envelope BEFORE treating an id-less object as a notification!
    // `{}` is an Invalid Request (-32600), NOT a silent notification.
    if (!hasId) {
      if (!validVersionAndMethod) {
        return rpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request");
      }
      if (msg.method === "notifications/cancelled") {
        this.handleCancelledNotification(msg.params, scope.sessionId ?? "default");
      }
      return null;
    }

    const id = validId ? (rawId as string | number | null) : null;
    if (!validId || !validVersionAndMethod) {
      return rpcError(id, JSONRPC_INVALID_REQUEST, "Invalid Request");
    }

    if (msg.method === "initialize") return rpcResult(id, this.handleInitialize(msg.params));
    if (msg.method === "ping") return rpcResult(id, {});
    if (msg.method === "tools/list") {
      try {
        return rpcResult(id, await this.handleToolsList(scope));
      } catch (err) {
        if (scope.signal?.aborted) {
          return rpcError(id, JSONRPC_SERVER_ERROR, "Request cancelled");
        }
        return rpcError(id, JSONRPC_SERVER_ERROR, err instanceof Error ? err.message : String(err));
      }
    }
    if (msg.method === "tools/call") return this.handleToolsCall(id, msg.params, scope);
    return rpcError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
  }

  private handleCancelledNotification(params: unknown, sessionId: string): void {
    if (!isPlainRecord(params)) return;
    const reqId = params.requestId;
    if (typeof reqId !== "string" && typeof reqId !== "number") return;
    const key = `${sessionId}:${formatRequestIdKey(reqId)}`;
    const controller = this.inFlightByKey.get(key);
    if (controller) {
      const reason =
        typeof params.reason === "string" && params.reason.trim()
          ? params.reason.trim()
          : "Cancelled by client";
      controller.abort(new Error(reason));
    }
  }

  private handleInitialize(params: unknown): Record<string, unknown> {
    const requested =
      isPlainRecord(params) && typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : "";
    const protocolVersion = (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
      requested,
    )
      ? requested
      : MCP_LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "agentx", version: this.serverVersion },
      instructions: MCP_SERVER_INSTRUCTIONS,
    };
  }

  private async listScopedDescriptors(scope: McpCallScope): Promise<McpToolDescriptor[]> {
    const byName = new Map<string, McpToolDescriptor>();
    for (const tool of this.mcp.list ? this.mcp.list() : []) {
      byName.set(tool.name, tool);
    }
    const scopedTools = (await this.resolveScopedTools?.(scope)) ?? [];
    for (const scoped of scopedTools) {
      if (!byName.has(scoped.name)) {
        const { execute: _, ...descriptor } = scoped;
        byName.set(scoped.name, descriptor);
      }
    }
    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  private async findTool(
    name: string,
    scope: McpCallScope,
  ): Promise<McpToolRegistration | undefined> {
    const globalTool = this.mcp.get(name);
    if (globalTool) return globalTool;
    const scopedTools = (await this.resolveScopedTools?.(scope)) ?? [];
    return scopedTools.find((t) => t.name === name);
  }

  private resolveEffectivePolicy(scope: McpCallScope): ResolvedLivePolicy {
    if (this.resolveLivePolicy) {
      return this.resolveLivePolicy(scope);
    }
    return {
      projectPolicy: scope.projectPolicy,
      agentPolicy: scope.agentPolicy,
    };
  }

  private async handleToolsList(
    scope: McpCallScope,
  ): Promise<{ tools: Record<string, unknown>[] }> {
    const all = await this.listScopedDescriptors(scope);
    const livePolicy = this.resolveEffectivePolicy(scope);
    if (livePolicy.deniedReason) {
      return { tools: [] };
    }
    const allowed = all.filter(
      (tool) =>
        evaluateToolAccess(tool, {
          projectPolicy: livePolicy.projectPolicy,
          agentPolicy: livePolicy.agentPolicy,
          userRole: scope.userRole,
        }).allowed,
    );
    return { tools: allowed.map(toMcpWireTool) };
  }

  private async handleToolsCall(
    id: string | number | null,
    params: unknown,
    scope: McpCallScope,
  ): Promise<JsonRpcResponse> {
    if (!this.accepting) {
      return rpcError(id, JSONRPC_SERVER_ERROR, "MCP bridge is shutting down");
    }
    if (!isPlainRecord(params) || typeof params.name !== "string" || !params.name.trim()) {
      return rpcError(id, JSONRPC_INVALID_PARAMS, "Tool name is required");
    }
    const rawArgs = params.arguments;
    if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
      return rpcError(id, JSONRPC_INVALID_PARAMS, "Tool arguments must be an object");
    }
    const toolArgs = (rawArgs ?? {}) as Record<string, unknown>;
    const toolName = params.name.trim();
    if (this.inFlightPromises.size >= this.maxConcurrentCalls) {
      return rpcError(id, JSONRPC_SERVER_ERROR, "Too many concurrent MCP tool calls");
    }

    // Register cancellation, timeout, and drain tracking SYNCHRONOUSLY before any await
    // (including async tool lookup / downstream reconciliation) so same-chunk cancels,
    // lookup timeouts, and drain() abort cleanly before tool.execute() ever starts.
    const timeoutMs = clampTimeout(scope.timeoutMs, this.defaultTimeoutMs);
    const controller = new AbortController();
    const sessionId = scope.sessionId ?? "default";
    const callKey =
      id !== null
        ? `${sessionId}:${formatRequestIdKey(id)}`
        : `${sessionId}:anon:${this.anonymousCallSeq++}`;
    this.inFlightByKey.set(callKey, controller);

    let timedOut = false;
    const onParentAbort = () => {
      controller.abort(scope.signal?.reason ?? new Error("Request cancelled"));
    };
    if (scope.signal) {
      if (scope.signal.aborted) {
        onParentAbort();
      } else {
        scope.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Tool "${toolName}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const execCtx: McpToolExecutionContext = {
      orgId: scope.orgId,
      projectId: scope.projectId,
      agentId: scope.agentId,
      userId: scope.userId,
      userRole: scope.userRole,
      workspaceId: scope.workspaceId,
      workspacePath: scope.workspacePath,
      signal: controller.signal,
    };

    let finishTrack!: () => void;
    const trackPromise = new Promise<void>((resolve) => {
      finishTrack = resolve;
    });
    this.inFlightPromises.add(trackPromise);

    try {
      if (controller.signal.aborted) {
        return rpcError(
          id,
          JSONRPC_SERVER_ERROR,
          timedOut ? `Tool "${toolName}" timed out after ${timeoutMs}ms` : "Request cancelled",
        );
      }

      const lookupScope: McpCallScope = { ...scope, signal: controller.signal };
      const tool = await raceWithAbort(this.findTool(toolName, lookupScope), controller.signal);
      if (controller.signal.aborted) {
        return rpcError(
          id,
          JSONRPC_SERVER_ERROR,
          timedOut ? `Tool "${toolName}" timed out after ${timeoutMs}ms` : "Request cancelled",
        );
      }
      if (!tool) {
        return rpcError(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
      }
      // Re-read authoritative project & agent policies AFTER async tool lookup / handshake
      // and right BEFORE tool.execute(), so mid-handshake revocations take effect immediately.
      const livePolicy = this.resolveEffectivePolicy(scope);
      if (livePolicy.deniedReason) {
        return rpcError(
          id,
          JSONRPC_INVALID_PARAMS,
          `Tool "${toolName}" is not permitted (${livePolicy.deniedReason})`,
        );
      }
      const decision = evaluateToolAccess(tool, {
        projectPolicy: livePolicy.projectPolicy,
        agentPolicy: livePolicy.agentPolicy,
        userRole: scope.userRole,
      });
      if (!decision.allowed) {
        return rpcError(
          id,
          JSONRPC_INVALID_PARAMS,
          `Tool "${toolName}" is not permitted (${decision.reason ?? "denied"})`,
        );
      }

      const execution = Promise.resolve().then(() => tool.execute(toolArgs, execCtx));
      const rawResult = await raceWithAbort(execution, controller.signal);
      if (controller.signal.aborted) {
        return rpcError(
          id,
          JSONRPC_SERVER_ERROR,
          timedOut ? `Tool "${toolName}" timed out after ${timeoutMs}ms` : "Request cancelled",
        );
      }
      return rpcResult(id, normalizeToolResult(rawResult));
    } catch (err) {
      if (timedOut) {
        return rpcError(
          id,
          JSONRPC_SERVER_ERROR,
          `Tool "${toolName}" timed out after ${timeoutMs}ms`,
        );
      }
      if (controller.signal.aborted) {
        return rpcError(id, JSONRPC_SERVER_ERROR, "Request cancelled");
      }
      return rpcResult(id, {
        content: [
          {
            type: "text",
            text: `Tool "${toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      });
    } finally {
      clearTimeout(timer);
      scope.signal?.removeEventListener("abort", onParentAbort);
      if (this.inFlightByKey.get(callKey) === controller) {
        this.inFlightByKey.delete(callKey);
      }
      this.inFlightPromises.delete(trackPromise);
      finishTrack();
    }
  }
}
