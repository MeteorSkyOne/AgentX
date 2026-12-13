import { describe, expect, test } from "bun:test";
import type { McpRegistryContract, McpToolRegistration } from "@agentx/plugin-sdk";
import { MCP_LATEST_PROTOCOL_VERSION, MCP_SUPPORTED_PROTOCOL_VERSIONS } from "../src/schema.ts";
import { evaluateToolAccess } from "../src/server/policy.ts";
import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JSONRPC_SERVER_ERROR,
  McpProtocolServer,
} from "../src/server/protocol.ts";
import { MAX_STDIO_LINE_BYTES, serveMcpStdio } from "../src/server/stdio.ts";

function createFakeMcpRegistry(initial: McpToolRegistration[] = []): McpRegistryContract {
  const map = new Map<string, McpToolRegistration>();
  for (const t of initial) map.set(t.name, t);
  return {
    register(tool) {
      map.set(tool.name, tool);
      return () => {
        if (map.get(tool.name) === tool) map.delete(tool.name);
      };
    },
    get(name) {
      return map.get(name);
    },
    list() {
      return Array.from(map.values()).map(({ execute: _, ...d }) => d);
    },
  };
}

describe("MCP policy engine (Project + Agent + RBAC)", () => {
  const sampleTool = { name: "get_post", pluginId: "mcp-bridge" };
  const adminTool = { name: "admin_op", pluginId: "ops", requiredRole: "admin" as const };

  test("default-open allows member tools and enforces requiredRole=admin", () => {
    expect(evaluateToolAccess(sampleTool, { userRole: "member" })).toEqual({ allowed: true });
    expect(evaluateToolAccess(adminTool, { userRole: "member" })).toEqual({
      allowed: false,
      reason: "admin_role_required",
    });
    expect(evaluateToolAccess(adminTool, { userRole: "admin" })).toEqual({ allowed: true });
    expect(evaluateToolAccess(adminTool, { userRole: "owner" })).toEqual({ allowed: true });
  });

  test("agent policy can only narrow project policy, never widen or bypass", () => {
    const projectDeny = { disabledTools: ["get_post"], disabledPlugins: [] };
    const agentAllow = { disabledTools: [], disabledPlugins: [], allowlist: ["get_post"] };
    expect(
      evaluateToolAccess(sampleTool, { projectPolicy: projectDeny, agentPolicy: agentAllow }),
    ).toEqual({
      allowed: false,
      reason: "disabled_by_project_policy",
    });

    const projectAllowlist = {
      disabledTools: [],
      disabledPlugins: [],
      allowlist: ["get_post", "search_post"],
    };
    const agentAllowlist = {
      disabledTools: [],
      disabledPlugins: [],
      allowlist: ["search_post"],
    };
    expect(
      evaluateToolAccess(sampleTool, {
        projectPolicy: projectAllowlist,
        agentPolicy: agentAllowlist,
      }),
    ).toEqual({
      allowed: false,
      reason: "not_in_agent_allowlist",
    });
    expect(
      evaluateToolAccess(
        { name: "search_post", pluginId: "mcp-bridge" },
        { projectPolicy: projectAllowlist, agentPolicy: agentAllowlist },
      ),
    ).toEqual({ allowed: true });

    expect(
      evaluateToolAccess(sampleTool, {
        projectPolicy: { disabledTools: [], disabledPlugins: ["mcp-bridge"] },
        agentPolicy: { disabledTools: [], disabledPlugins: [], allowlist: ["get_post"] },
      }),
    ).toEqual({
      allowed: false,
      reason: "disabled_by_project_policy",
    });
  });
});

describe("McpProtocolServer JSON-RPC 2.0 compliance & cancellation", () => {
  test("validates JSON-RPC error codes, protocol version negotiation, and silent notifications", async () => {
    const registry = createFakeMcpRegistry([
      {
        name: "echo",
        description: "Echo input",
        pluginId: "test-plugin",
        inputJsonSchema: { type: "object", properties: { text: { type: "string" } } },
        execute: async (args) => ({ content: [{ type: "text", text: String(args.text ?? "") }] }),
      },
      {
        name: "secret_admin",
        description: "Admin only",
        pluginId: "test-plugin",
        requiredRole: "admin",
        inputJsonSchema: { type: "object", properties: {} },
        execute: async () => "ok",
      },
    ]);
    const server = new McpProtocolServer({ mcp: registry });

    // Parse error
    const parseErr = await server.handleRawJson("{bad json");
    expect(parseErr?.error?.code).toBe(JSONRPC_PARSE_ERROR);
    expect(parseErr?.id).toBeNull();

    // Invalid request (both bad version with id AND malformed `{}` without id)
    const invalidReq = await server.handleMessage({ jsonrpc: "1.0", id: 1, method: "ping" });
    expect(invalidReq?.error?.code).toBe(JSONRPC_INVALID_REQUEST);
    const emptyObjReq = await server.handleMessage({});
    expect(emptyObjReq?.error?.code).toBe(JSONRPC_INVALID_REQUEST);
    expect(emptyObjReq?.id).toBeNull();

    // Notification must never produce a response
    const notifResp = await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifResp).toBeNull();

    // Protocol version negotiation
    for (const ver of MCP_SUPPORTED_PROTOCOL_VERSIONS) {
      const init = await server.handleMessage({
        jsonrpc: "2.0",
        id: `init-${ver}`,
        method: "initialize",
        params: { protocolVersion: ver },
      });
      expect((init?.result as { protocolVersion?: string } | undefined)?.protocolVersion).toBe(ver);
    }
    const fallbackInit = await server.handleMessage({
      jsonrpc: "2.0",
      id: "init-unknown",
      method: "initialize",
      params: { protocolVersion: "2099-01-01" },
    });
    expect(
      (fallbackInit?.result as { protocolVersion?: string } | undefined)?.protocolVersion,
    ).toBe(MCP_LATEST_PROTOCOL_VERSION);

    // Ping & unknown method
    expect(await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {},
    });
    const notFound = await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "unknown/x" });
    expect(notFound?.error?.code).toBe(JSONRPC_METHOD_NOT_FOUND);

    // Policy & RBAC enforced on BOTH tools/list and tools/call
    const memberList = await server.handleMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      { userRole: "member" },
    );
    expect(
      ((memberList?.result as { tools?: { name: string }[] } | undefined)?.tools ?? []).map(
        (t) => t.name,
      ),
    ).toEqual(["echo"]);

    const memberAdminCall = await server.handleMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "secret_admin" } },
      { userRole: "member" },
    );
    expect(memberAdminCall?.error?.code).toBe(JSONRPC_INVALID_PARAMS);

    const adminCall = await server.handleMessage(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "secret_admin" } },
      { userRole: "admin" },
    );
    expect(adminCall?.result).toEqual({ content: [{ type: "text", text: "ok" }] });

    // Non-object arguments rejected
    const badArgs = await server.handleMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "echo", arguments: ["bad"] },
    });
    expect(badArgs?.error?.code).toBe(JSONRPC_INVALID_PARAMS);
  });

  test("enforces timeout, AbortSignal, concurrency limit, session-isolated cancel, and quiesce/drain", async () => {
    let abortedCount = 0;
    const registry = createFakeMcpRegistry([
      {
        name: "slow",
        description: "Waits until delay or abort",
        pluginId: "test-plugin",
        inputJsonSchema: { type: "object", properties: { ms: { type: "number" } } },
        execute: async (args, ctx) => {
          const ms = Number(args.ms ?? 2_000);
          return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => resolve("finished"), ms);
            ctx?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                abortedCount++;
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
        },
      },
      {
        name: "thrower",
        description: "Throws an error",
        pluginId: "test-plugin",
        inputJsonSchema: { type: "object", properties: {} },
        execute: async () => {
          throw new Error("boom");
        },
      },
    ]);

    const server = new McpProtocolServer({ mcp: registry, maxConcurrentCalls: 2 });

    // Tool runtime failure becomes MCP isError: true result
    const errRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: "err",
      method: "tools/call",
      params: { name: "thrower", arguments: {} },
    });
    expect((errRes?.result as { isError?: boolean } | undefined)?.isError).toBe(true);

    // Timeout
    const timeoutRes = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: "t1",
        method: "tools/call",
        params: { name: "slow", arguments: { ms: 5_000 } },
      },
      { timeoutMs: 120 },
    );
    expect(timeoutRes?.error?.code).toBe(JSONRPC_SERVER_ERROR);
    expect(timeoutRes?.error?.message).toContain("timed out");

    // Session-isolated notifications/cancelled: session A and session B both use id: 1
    const callA = server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "slow", arguments: { ms: 250 } },
      },
      { sessionId: "session-A" },
    );
    const callB = server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "slow", arguments: { ms: 180 } },
      },
      { sessionId: "session-B" },
    );

    // Concurrency limit hit (maxConcurrentCalls=2)
    await new Promise((r) => setTimeout(r, 20));
    const overflow = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "slow", arguments: { ms: 50 } },
      },
      { sessionId: "session-C" },
    );
    expect(overflow?.error?.code).toBe(JSONRPC_SERVER_ERROR);
    expect(overflow?.error?.message).toContain("Too many concurrent");

    // Cancel ONLY session-A id:1
    await server.handleMessage(
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
      { sessionId: "session-A" },
    );
    const [resA, resB] = await Promise.all([callA, callB]);
    expect(resA?.error?.code).toBe(JSONRPC_SERVER_ERROR);
    expect(resA?.error?.message).toContain("cancelled");
    expect(resB?.result).toEqual({ content: [{ type: "text", text: "finished" }] });
    expect(abortedCount).toBeGreaterThanOrEqual(2);

    // Quiesce rejects new calls, drain cancels active calls
    const active = server.handleMessage({
      jsonrpc: "2.0",
      id: "drain-1",
      method: "tools/call",
      params: { name: "slow", arguments: { ms: 5_000 } },
    });
    await new Promise((r) => setTimeout(r, 20));
    server.quiesce();
    const rejected = await server.handleMessage({
      jsonrpc: "2.0",
      id: "after-quiesce",
      method: "tools/call",
      params: { name: "slow", arguments: { ms: 10 } },
    });
    expect(rejected?.error?.code).toBe(JSONRPC_SERVER_ERROR);
    await server.drain(60);
    const drainedRes = await active;
    expect(drainedRes?.error?.code).toBe(JSONRPC_SERVER_ERROR);
    expect(server.activeCallCount).toBe(0);
  });
});

describe("serveMcpStdio concurrent NDJSON transport", () => {
  test("cancels in-flight request via live notifications/cancelled and survives oversized frames", async () => {
    const registry = createFakeMcpRegistry([
      {
        name: "wait",
        description: "Wait tool",
        pluginId: "test-plugin",
        inputJsonSchema: { type: "object", properties: { ms: { type: "number" } } },
        execute: async (args, ctx) =>
          new Promise<string>((resolve, reject) => {
            const t = setTimeout(() => resolve("done"), Number(args.ms ?? 2_000));
            ctx?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                reject(new Error("aborted"));
              },
              { once: true },
            );
          }),
      },
    ]);
    const server = new McpProtocolServer({ mcp: registry });

    const encoder = new TextEncoder();
    let pushChunk!: (s: string) => void;
    let closeInput!: () => void;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        pushChunk = (s) => controller.enqueue(encoder.encode(s));
        closeInput = () => controller.close();
      },
    });

    const outputs: Record<string, unknown>[] = [];
    const loop = serveMcpStdio(server, input, (line) => {
      outputs.push(JSON.parse(line) as Record<string, unknown>);
    });

    pushChunk(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait", arguments: { ms: 5_000 } } })}\n`,
    );
    await new Promise((r) => setTimeout(r, 30));
    pushChunk(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })}\n`,
    );

    // Send oversized line (> 16 MiB) followed by valid ping
    pushChunk(`${"x".repeat(MAX_STDIO_LINE_BYTES + 128)}\n`);
    pushChunk(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
    closeInput();

    await loop;
    const byId = new Map(outputs.map((o) => [String(o.id), o]));
    expect((byId.get("1")?.error as { code?: number })?.code).toBe(JSONRPC_SERVER_ERROR);
    expect((byId.get("null")?.error as { code?: number })?.code).toBe(JSONRPC_PARSE_ERROR);
    expect((byId.get("2") as { result?: unknown })?.result).toEqual({});
  });

  test("R1 P2 #1: preserves numeric vs string request IDs and scopes cancelSession", async () => {
    const registry = createFakeMcpRegistry([
      {
        name: "delay",
        description: "Delay tool",
        pluginId: "test-plugin",
        inputJsonSchema: { type: "object", properties: {} },
        execute: async (_args, ctx) =>
          new Promise<string>((resolve, reject) => {
            const t = setTimeout(() => resolve("ok"), 160);
            ctx?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                reject(new Error("aborted"));
              },
              { once: true },
            );
          }),
      },
    ]);
    const server = new McpProtocolServer({ mcp: registry });
    const scope = { sessionId: "typed-id-session" };
    const numCall = server.handleMessage(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "delay" } },
      scope,
    );
    const strCall = server.handleMessage(
      { jsonrpc: "2.0", id: "7", method: "tools/call", params: { name: "delay" } },
      scope,
    );
    await new Promise((r) => setTimeout(r, 20));
    await server.handleMessage(
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } },
      scope,
    );
    const [numRes, strRes] = await Promise.all([numCall, strCall]);
    expect(numRes?.error?.code).toBe(JSONRPC_SERVER_ERROR);
    expect(strRes?.result).toEqual({ content: [{ type: "text", text: "ok" }] });

    // cancelSession cancels only target session, leaving other session unaffected
    const sessA = server.handleMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delay" } },
      { sessionId: "sess-a" },
    );
    const sessB = server.handleMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delay" } },
      { sessionId: "sess-b" },
    );
    await new Promise((r) => setTimeout(r, 20));
    server.cancelSession("sess-a", "closed");
    const [resA, resB] = await Promise.all([sessA, sessB]);
    expect(resA?.error?.code).toBe(JSONRPC_SERVER_ERROR);
    expect(resB?.result).toEqual({ content: [{ type: "text", text: "ok" }] });
  });

  test("R2 P1 #3: cancels same-chunk stdio call before execute and bounds lookup phase for cancel, drain, and timeout", async () => {
    const encoder = new TextEncoder();
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "local" } };
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };

    // 1. Same-chunk [call, cancel] on stdio -> cancelled BEFORE execute() runs (starts === 0)
    let sameChunkStarts = 0;
    const sameChunkTool: McpToolRegistration = {
      name: "local",
      pluginId: "fixture",
      description: "local",
      inputJsonSchema: { type: "object" },
      execute: async () => {
        sameChunkStarts++;
        return "ok";
      },
    };
    const sameChunkServer = new McpProtocolServer({ mcp: createFakeMcpRegistry([sameChunkTool]) });
    const sameChunkStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(`${JSON.stringify(call)}\n${JSON.stringify(cancel)}\n`));
        c.close();
      },
    });
    const sameChunkOut: Record<string, unknown>[] = [];
    await serveMcpStdio(sameChunkServer, sameChunkStream, (line) => {
      sameChunkOut.push(JSON.parse(line) as Record<string, unknown>);
    });
    expect(sameChunkStarts).toBe(0);
    expect(sameChunkOut).toHaveLength(1);
    expect((sameChunkOut[0]?.error as { code?: number })?.code).toBe(JSONRPC_SERVER_ERROR);

    // 2. Slow async lookup: cancel, drain, and timeout all track activeCallCount and abort before execute()
    for (const mode of ["cancel", "drain", "timeout"] as const) {
      let starts = 0;
      const slowLookupTool: McpToolRegistration = {
        name: "local",
        pluginId: "fixture",
        description: "local",
        inputJsonSchema: { type: "object" },
        execute: async () => {
          starts++;
          return "ok";
        },
      };
      const server = new McpProtocolServer({
        mcp: createFakeMcpRegistry([]),
        resolveScopedTools: async () => {
          await Bun.sleep(350);
          return [slowLookupTool];
        },
      });
      const scope = { sessionId: `probe-${mode}`, timeoutMs: 100 };
      const t0 = Date.now();
      const task = server.handleMessage(call, scope);
      await Bun.sleep(20);
      expect(server.activeCallCount).toBe(1);
      if (mode === "cancel") {
        await server.handleMessage(cancel, scope);
      } else if (mode === "drain") {
        await server.drain(15);
      }
      const res = await task;
      const elapsed = Date.now() - t0;
      expect(starts).toBe(0);
      expect(server.activeCallCount).toBe(0);
      expect(res?.error?.code).toBe(JSONRPC_SERVER_ERROR);
      expect(elapsed).toBeLessThan(260);
      if (mode === "timeout") {
        expect(res?.error?.message).toContain("timed out");
      }
    }
  });

  test("R3 P1 #1: re-evaluates live project and agent policies AFTER async tool lookup and blocks execution on mid-handshake revocation", async () => {
    let executed = 0;
    const tool: McpToolRegistration = {
      name: "mcp.demo.echo1",
      pluginId: "mcp-bridge:demo",
      description: "Downstream echo",
      inputJsonSchema: { type: "object" },
      execute: async () => {
        executed++;
        return "should-not-run";
      },
    };
    let liveProjectDisabled: string[] = [];
    let liveAgentDisabled: string[] = [];
    let releaseLookup!: () => void;

    const server = new McpProtocolServer({
      mcp: createFakeMcpRegistry([]),
      resolveScopedTools: async () => {
        await new Promise<void>((r) => {
          releaseLookup = r;
        });
        return [tool];
      },
      resolveLivePolicy: () => ({
        projectPolicy: { disabledTools: [...liveProjectDisabled], disabledPlugins: [] },
        agentPolicy: { disabledTools: [...liveAgentDisabled], disabledPlugins: [] },
      }),
    });

    // 1. Revoked by project policy mid-lookup
    const p1 = server.handleMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mcp.demo.echo1" } },
      {
        orgId: "org_1",
        projectId: "prj_1",
        projectPolicy: { disabledTools: [], disabledPlugins: [] },
      },
    );
    await Bun.sleep(10);
    liveProjectDisabled = ["mcp.demo.echo1"];
    releaseLookup();
    const r1 = await p1;
    expect(r1?.error?.code).toBe(JSONRPC_INVALID_PARAMS);
    expect(r1?.error?.message).toContain("disabled_by_project_policy");
    expect(executed).toBe(0);

    // 2. Revoked by agent policy mid-lookup
    liveProjectDisabled = [];
    const p2 = server.handleMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mcp.demo.echo1" } },
      {
        orgId: "org_1",
        projectId: "prj_1",
        agentId: "agt_1",
        agentPolicy: { disabledTools: [], disabledPlugins: [] },
      },
    );
    await Bun.sleep(10);
    liveAgentDisabled = ["mcp.demo.echo1"];
    releaseLookup();
    const r2 = await p2;
    expect(r2?.error?.code).toBe(JSONRPC_INVALID_PARAMS);
    expect(r2?.error?.message).toContain("disabled_by_agent_policy");
    expect(executed).toBe(0);
  });

  test("R5 P1: aborts stalled writeLine on post-EOF signal abort and bounds writeChain drain timeout", async () => {
    const server = new McpProtocolServer({ mcp: createFakeMcpRegistry([]) });
    const encoder = new TextEncoder();

    // Case 1: EOF arrives while writeLine is blocked on backpressure, then signal aborts after 40ms
    const ac1 = new AbortController();
    let write1SignalAborted = false;
    const input1 = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`));
        c.close();
      },
    });
    const t0 = Date.now();
    const serve1 = serveMcpStdio(
      server,
      input1,
      (_line, writeSignal) =>
        new Promise<void>((resolve) => {
          if (writeSignal?.aborted) {
            write1SignalAborted = true;
            resolve();
            return;
          }
          writeSignal?.addEventListener(
            "abort",
            () => {
              write1SignalAborted = true;
              resolve();
            },
            { once: true },
          );
        }),
      { signal: ac1.signal, drainTimeoutMs: 5_000 },
    );
    await Bun.sleep(40);
    ac1.abort();
    const settled1 = await Promise.race([
      serve1.then(() => "done"),
      Bun.sleep(800).then(() => "hang"),
    ]);
    expect(settled1).toBe("done");
    expect(write1SignalAborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(600);

    // Case 2: Uncooperative writeLine that ignores signal -> MUST still exit within drainTimeoutMs
    const input2 = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`));
        c.close();
      },
    });
    const t2 = Date.now();
    const serve2 = serveMcpStdio(
      server,
      input2,
      () =>
        new Promise<void>(() => {
          // intentionally never resolves
        }),
      { drainTimeoutMs: 120 },
    );
    const settled2 = await Promise.race([
      serve2.then(() => "done"),
      Bun.sleep(800).then(() => "hang"),
    ]);
    expect(settled2).toBe("done");
    expect(Date.now() - t2).toBeLessThan(600);
  });

  test("R6 P1 & P2 #1: bounds pending output bytes/in-flight requests under backpressure, supports progress-aware drain, and reports truncated frames", async () => {
    const encoder = new TextEncoder();

    // 1. Bounded output queue + backpressure admission + queued cancellation + ordered resume
    let executed = 0;
    const payloadText = "A".repeat(64 * 1024);
    const bigTool: McpToolRegistration = {
      name: "big_echo",
      pluginId: "test",
      description: "Returns 64KiB text",
      inputJsonSchema: { type: "object", properties: { seq: { type: "number" } } },
      execute: async (args) => {
        executed++;
        return `${String(args.seq ?? 0)}:${payloadText}`;
      },
    };
    const server = new McpProtocolServer({ mcp: createFakeMcpRegistry([bigTool]) });

    let pushLine!: (obj: unknown) => void;
    let closeInput!: () => void;
    const input = new ReadableStream<Uint8Array>({
      start(c) {
        pushLine = (o) => c.enqueue(encoder.encode(`${JSON.stringify(o)}\n`));
        closeInput = () => c.close();
      },
    });

    let writePaused = true;
    const wakeRef: { fn: (() => void) | null } = { fn: null };
    const receivedFrames: Array<Record<string, unknown>> = [];
    const loop = serveMcpStdio(
      server,
      input,
      async (line, writeSignal) => {
        while (writePaused && !writeSignal?.aborted) {
          await new Promise<void>((resolve) => {
            wakeRef.fn = resolve;
            writeSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        if (writeSignal?.aborted) return;
        receivedFrames.push(JSON.parse(line) as Record<string, unknown>);
      },
      {
        maxPendingOutputBytes: 128 * 1024,
        maxPendingOutputMessages: 4,
        maxInFlightRequests: 4,
        drainTimeoutMs: 2_000,
      },
    );

    // Push 20 requests while writer is paused
    for (let i = 1; i <= 20; i++) {
      pushLine({
        jsonrpc: "2.0",
        id: i,
        method: "tools/call",
        params: { name: "big_echo", arguments: { seq: i } },
      });
    }
    await Bun.sleep(60);
    // Bounded admission: MUST NOT have executed all 20 requests while stdout is stalled!
    expect(executed).toBeLessThanOrEqual(4);

    // Cancel queued request #19 while still paused -> MUST never execute #19!
    pushLine({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 19 } });
    await Bun.sleep(30);
    expect(executed).toBeLessThanOrEqual(4);

    // Resume writer -> all 20 frames (19 successes + 1 cancellation error) drain cleanly!
    writePaused = false;
    wakeRef.fn?.();
    closeInput();
    const res1 = await loop;
    expect(res1).toEqual({ complete: true, truncatedFrame: false });
    expect(executed).toBe(19);
    expect(receivedFrames).toHaveLength(20);
    const canceledFrame = receivedFrames.find((f) => f.id === 19);
    expect((canceledFrame?.error as { code?: number } | undefined)?.code).toBe(-32000);
    const okIds = receivedFrames
      .filter((f) => f.result !== undefined)
      .map((f) => f.id as number)
      .sort((a, b) => a - b);
    expect(okIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 20]);

    // 2. Progress-aware drain: slow continuous writes exceed drainTimeoutMs wall-clock (100ms)
    //    but keep reporting progress every 25ms -> MUST finish completely without truncation!
    const slowInput = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`));
        c.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`));
        c.close();
      },
    });
    const slowOut: string[] = [];
    const slowRes = await serveMcpStdio(
      server,
      slowInput,
      async (line, writeSignal, onProgress) => {
        for (let step = 0; step < 5; step++) {
          if (writeSignal?.aborted) return;
          await Bun.sleep(25);
          onProgress?.(Math.ceil(line.length / 5));
        }
        if (!writeSignal?.aborted) slowOut.push(line);
      },
      { drainTimeoutMs: 100, maxDrainTimeoutMs: 3_000 },
    );
    expect(slowRes).toEqual({ complete: true, truncatedFrame: false });
    expect(slowOut).toHaveLength(2);

    // 3. Stalled mid-frame write (partial progress then stall past drainTimeoutMs) -> reports truncatedFrame: true!
    const stallInput = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" })}\n`));
        c.close();
      },
    });
    const stallRes = await serveMcpStdio(
      server,
      stallInput,
      async (_line, writeSignal, onProgress) => {
        // Write partial bytes, then hang until aborted by stall timer
        onProgress?.(5);
        await new Promise<void>((resolve) => {
          writeSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      { drainTimeoutMs: 80, maxDrainTimeoutMs: 1_000 },
    );
    expect(stallRes.complete).toBe(false);
    expect(stallRes.truncatedFrame).toBe(true);
  });

  test("R7 P1 #1/#2 & P2 #1/#2: enforces output capacity on cancel/control frames, handles full-queue cancel & EOF stall, and validates JSON-RPC cancel envelope", async () => {
    const encoder = new TextEncoder();

    // 1. P1 #2: 128 rapid (call + cancel) pairs with 4KiB string IDs while writer is paused ->
    //    active output queue MUST stay strictly within maxPendingOutputMessages & maxPendingOutputBytes,
    //    tool starts MUST remain 0, and resuming drains all frames cleanly!
    let starts1 = 0;
    const recTool: McpToolRegistration = {
      name: "record_r7",
      pluginId: "test",
      description: "Record execution",
      inputJsonSchema: { type: "object" },
      execute: async () => {
        starts1++;
        return "OK";
      },
    };
    const server1 = new McpProtocolServer({ mcp: createFakeMcpRegistry([recTool]) });
    let push1!: (text: string) => void;
    let close1!: () => void;
    const input1 = new ReadableStream<Uint8Array>({
      start(c) {
        push1 = (s) => c.enqueue(encoder.encode(s));
        close1 = () => c.close();
      },
    });
    let paused1 = true;
    const wake1: { fn: (() => void) | null } = { fn: null };
    let writtenCount1 = 0;
    let errorCount1 = 0;
    const serve1 = serveMcpStdio(
      server1,
      input1,
      async (line, writeSignal) => {
        while (paused1 && !writeSignal?.aborted) {
          await new Promise<void>((r) => {
            wake1.fn = r;
            writeSignal?.addEventListener("abort", () => r(), { once: true });
          });
        }
        if (writeSignal?.aborted) return;
        writtenCount1++;
        if ((JSON.parse(line) as { error?: { code?: number } }).error?.code === -32000) {
          errorCount1++;
        }
      },
      {
        maxPendingOutputMessages: 4,
        maxPendingOutputBytes: 64 * 1024,
        maxControlOutputMessages: 8,
        maxControlOutputBytes: 64 * 1024,
        drainTimeoutMs: 2_000,
      },
    );
    push1(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" })}\n`);
    await Bun.sleep(15);
    for (let i = 1; i <= 128; i++) {
      const id = `${i}-${"k".repeat(4096)}`;
      push1(
        `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "record_r7" } })}\n` +
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`,
      );
    }
    await Bun.sleep(40);
    expect(starts1).toBe(0);
    close1();
    paused1 = false;
    wake1.fn?.();
    const res1 = await serve1;
    expect(res1).toEqual({ complete: true, truncatedFrame: false });
    expect(starts1).toBe(0);
    // Bounded output (4) + control buffer (8) -> at most 1 ping + 11 queued-cancel responses;
    // excess queued-cancel responses are suppressed per MCP Cancellation spec so stdin never stalls.
    expect(writtenCount1).toBeGreaterThanOrEqual(2);
    expect(writtenCount1).toBeLessThanOrEqual(12);
    expect(errorCount1).toBe(writtenCount1 - 1);

    // 2. P1 #1 & P2 #1: Full input queue (maxQueuedRequests = 4) with cancel at 4 AND 6 (over capacity),
    //    plus EOF stall timeout when full with NO cancel!
    for (const queuedCount of [3, 4, 6]) {
      let execs = 0;
      const tool2: McpToolRegistration = {
        name: "side_effect",
        pluginId: "test",
        description: "Side effect",
        inputJsonSchema: { type: "object" },
        execute: async () => {
          execs++;
          return "DONE";
        },
      };
      const server2 = new McpProtocolServer({ mcp: createFakeMcpRegistry([tool2]) });
      let push2!: (text: string) => void;
      let close2!: () => void;
      const input2 = new ReadableStream<Uint8Array>({
        start(c) {
          push2 = (s) => c.enqueue(encoder.encode(s));
          close2 = () => c.close();
        },
      });
      let paused2 = true;
      const wake2: { fn: (() => void) | null } = { fn: null };
      const out2: Array<Record<string, unknown>> = [];
      const serve2 = serveMcpStdio(
        server2,
        input2,
        async (line, writeSignal) => {
          while (paused2 && !writeSignal?.aborted) {
            await new Promise<void>((r) => {
              wake2.fn = r;
              writeSignal?.addEventListener("abort", () => r(), { once: true });
            });
          }
          if (writeSignal?.aborted) return;
          out2.push(JSON.parse(line) as Record<string, unknown>);
        },
        {
          maxInFlightRequests: 1,
          maxPendingOutputMessages: 1,
          maxQueuedRequests: 4,
          maxControlOutputMessages: 8,
          drainTimeoutMs: 1_500,
        },
      );
      // Occupy the single in-flight/output slot with a ping
      push2(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      await Bun.sleep(15);
      // Queue `queuedCount` requests with target tool at head (id=2)
      let batch = `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "side_effect" } })}\n`;
      for (let i = 3; i < 2 + queuedCount; i++) {
        batch += `${JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" })}\n`;
      }
      push2(batch);
      await Bun.sleep(20);
      // Send cancellation for head tool (id=2) and close stdin
      push2(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`,
      );
      close2();
      await Bun.sleep(20);
      expect(execs).toBe(0);
      paused2 = false;
      wake2.fn?.();
      const res2 = await serve2;
      expect(res2).toEqual({ complete: true, truncatedFrame: false });
      expect(execs).toBe(0);
      const id2Frame = out2.find((m) => m.id === 2);
      expect((id2Frame?.error as { code?: number } | undefined)?.code).toBe(-32000);
      if (queuedCount > 4) {
        const overloaded = out2.filter((m) =>
          String((m.error as { message?: string } | undefined)?.message ?? "").includes(
            "overloaded",
          ),
        );
        expect(overloaded).toHaveLength(queuedCount - 4);
      }
    }

    // Full input queue + EOF + stalled stdout (no cancel) -> MUST exit at drainTimeoutMs (not hang!)
    const serverEof = new McpProtocolServer({ mcp: createFakeMcpRegistry([]) });
    const inputEof = new ReadableStream<Uint8Array>({
      start(c) {
        let s = "";
        for (let i = 1; i <= 6; i++) {
          s += `${JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" })}\n`;
        }
        c.enqueue(encoder.encode(s));
        c.close();
      },
    });
    const tEof = Date.now();
    const resEof = await serveMcpStdio(
      serverEof,
      inputEof,
      async (_line, writeSignal, onProgress) => {
        onProgress?.(4);
        await new Promise<void>((r) => {
          writeSignal?.addEventListener("abort", () => r(), { once: true });
        });
      },
      {
        maxInFlightRequests: 1,
        maxPendingOutputMessages: 1,
        maxQueuedRequests: 4,
        drainTimeoutMs: 100,
      },
    );
    expect(Date.now() - tEof).toBeLessThan(600);
    expect(resEof.complete).toBe(false);
    expect(resEof.truncatedFrame).toBe(true);

    // 3. P2 #2: Strict JSON-RPC 2.0 cancellation envelope validation
    //    - Escaped `notifications\/cancelled` MUST cancel queued tool
    //    - `jsonrpc: "1.0"` MUST NOT cancel
    //    - `id: 99` MUST NOT cancel AND MUST produce a response for id: 99
    for (const tc of [
      {
        label: "escaped-slash",
        cancelRaw:
          '{"jsonrpc":"2.0","method":"notifications\\/cancelled","params":{"requestId":9}}\n',
        expectExec: 0,
        expectId99: false,
      },
      {
        label: "wrong-jsonrpc",
        cancelRaw:
          '{"jsonrpc":"1.0","method":"notifications/cancelled","params":{"requestId":9}}\n',
        expectExec: 1,
        expectId99: false,
      },
      {
        label: "has-id-99",
        cancelRaw:
          '{"jsonrpc":"2.0","id":99,"method":"notifications/cancelled","params":{"requestId":9}}\n',
        expectExec: 1,
        expectId99: true,
      },
    ]) {
      let execCount = 0;
      const t3: McpToolRegistration = {
        name: "env_tool",
        pluginId: "test",
        description: "Env tool",
        inputJsonSchema: { type: "object" },
        execute: async () => {
          execCount++;
          return "RAN";
        },
      };
      const s3 = new McpProtocolServer({ mcp: createFakeMcpRegistry([t3]) });
      const in3 = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            encoder.encode(
              `${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "env_tool" } })}\n${tc.cancelRaw}`,
            ),
          );
          c.close();
        },
      });
      const out3: Array<Record<string, unknown>> = [];
      await serveMcpStdio(s3, in3, (line) => {
        out3.push(JSON.parse(line) as Record<string, unknown>);
      });
      expect(execCount).toBe(tc.expectExec);
      const id9 = out3.find((m) => m.id === 9);
      if (tc.expectExec === 0) {
        expect((id9?.error as { code?: number } | undefined)?.code).toBe(-32000);
      } else {
        expect(id9?.result).toBeDefined();
      }
      if (tc.expectId99) {
        const id99 = out3.find((m) => m.id === 99);
        expect((id99?.error as { code?: number } | undefined)?.code).toBe(-32601);
      }
    }

    // 4. Admission accounting when output already holds frames + single large request on empty queue
    let admittedWhileBackpressured = 0;
    const t4: McpToolRegistration = {
      name: "count_tool",
      pluginId: "test",
      description: "Counts admissions",
      inputJsonSchema: { type: "object" },
      execute: async (args) => {
        admittedWhileBackpressured++;
        return String((args as { data?: string }).data?.length ?? 0);
      },
    };
    const s4 = new McpProtocolServer({ mcp: createFakeMcpRegistry([t4]) });
    const out4: Array<Record<string, unknown>> = [];
    let paused4 = true;
    const wake4: { fn: (() => void) | null } = { fn: null };
    const in4 = new ReadableStream<Uint8Array>({
      start(c) {
        // Queue 3 cancelled calls (fills 3 of 4 output slots), then 5 ordinary calls
        let payload = "";
        for (let i = 1; i <= 3; i++) {
          payload += `${JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "count_tool" } })}\n`;
          payload += `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: i } })}\n`;
        }
        for (let i = 10; i < 15; i++) {
          payload += `${JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "count_tool" } })}\n`;
        }
        c.enqueue(encoder.encode(payload));
        c.close();
      },
    });
    const serve4 = serveMcpStdio(
      s4,
      in4,
      async (line) => {
        if (paused4) {
          await new Promise<void>((r) => {
            wake4.fn = r;
          });
        }
        out4.push(JSON.parse(line) as Record<string, unknown>);
      },
      { maxInFlightRequests: 8, maxPendingOutputMessages: 4, drainTimeoutMs: 1_500 },
    );
    await Bun.sleep(25);
    // Only 1 remaining output slot (4 - 3 = 1) -> MUST admit at most 1 ordinary call while stalled!
    expect(admittedWhileBackpressured).toBe(1);
    paused4 = false;
    wake4.fn?.();
    const res4 = await serve4;
    expect(res4).toEqual({ complete: true, truncatedFrame: false });
    expect(admittedWhileBackpressured).toBe(5);

    // Single valid request larger than maxQueuedRequestBytes on empty queue must succeed
    const out5: Array<Record<string, unknown>> = [];
    const in5 = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          encoder.encode(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "count_tool", arguments: { data: "A".repeat(4096) } } })}\n`,
          ),
        );
        c.close();
      },
    });
    const res5 = await serveMcpStdio(
      s4,
      in5,
      (line) => {
        out5.push(JSON.parse(line) as Record<string, unknown>);
      },
      { maxQueuedRequestBytes: 512 },
    );
    expect(res5).toEqual({ complete: true, truncatedFrame: false });
    expect(out5).toHaveLength(1);
    expect(out5[0]?.result).toBeDefined();
  });

  test("R8 P1 & P2 #1/#2: decouples active/lookup cancel from control buffer capacity, enforces strict output bounds in reverse order, and emits -32700/-32600 under full queue", async () => {
    const encoder = new TextEncoder();

    // 1. P1 (lookup cancel past control buffer capacity): 38/39/40/60 (call, cancel) pairs + cancel(2)
    for (const pairs of [38, 39, 40, 60]) {
      let execStarts = 0;
      const lookupGate = Promise.withResolvers<void>();
      const enteredLookup = Promise.withResolvers<void>();
      const writeGate = Promise.withResolvers<void>();
      const tool: McpToolRegistration = {
        name: "lookup_target",
        pluginId: "test",
        description: "Must not execute after cancel",
        inputJsonSchema: { type: "object" },
        execute: async () => {
          execStarts++;
          return "EXECUTED";
        },
      };
      const server = new McpProtocolServer({
        mcp: createFakeMcpRegistry([]),
        resolveScopedTools: async () => {
          enteredLookup.resolve();
          await lookupGate.promise;
          return [tool];
        },
      });
      let push!: (s: string) => void;
      let close!: () => void;
      const input = new ReadableStream<Uint8Array>({
        start(c) {
          push = (s) => c.enqueue(encoder.encode(s));
          close = () => {
            try {
              c.close();
            } catch {
              // reader.cancel() already closed controller on overload abort
            }
          };
        },
      });
      const out: Array<Record<string, unknown>> = [];
      const serve = serveMcpStdio(server, input, async (line) => {
        await writeGate.promise;
        out.push(JSON.parse(line) as Record<string, unknown>);
      });
      push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      await Bun.sleep(15);
      push(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lookup_target" } })}\n`,
      );
      await enteredLookup.promise;
      let flood = "";
      for (let i = 0; i < pairs; i++) {
        const id = i + 10;
        flood += `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "lookup_target" } })}\n`;
        flood += `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`;
      }
      flood += `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`;
      push(flood);
      await Bun.sleep(25);
      expect(server.activeCallCount).toBe(0);
      lookupGate.resolve();
      await Bun.sleep(25);
      expect(execStarts).toBe(0);
      close();
      writeGate.resolve();
      const res = await serve;
      expect(res).toEqual({ complete: true, truncatedFrame: false });
      const id2 = out.find((m) => m.id === 2);
      expect((id2?.error as { code?: number } | undefined)?.code).toBe(-32000);
    }

    // 2. P1 (active executing tool cancel past control buffer capacity): separate write after 50 pairs
    {
      let aborted = false;
      let committed = false;
      const started = Promise.withResolvers<void>();
      const writeGate = Promise.withResolvers<void>();
      const tool: McpToolRegistration = {
        name: "slow_commit",
        pluginId: "test",
        description: "Commits unless aborted",
        inputJsonSchema: { type: "object" },
        execute: async (_args, ctx) => {
          started.resolve();
          await new Promise<void>((r) => {
            const t = setTimeout(r, 400);
            ctx?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                aborted = true;
                r();
              },
              { once: true },
            );
          });
          if (!ctx?.signal?.aborted) committed = true;
          return "COMMITTED";
        },
      };
      const server = new McpProtocolServer({ mcp: createFakeMcpRegistry([tool]) });
      let push!: (s: string) => void;
      let close!: () => void;
      const input = new ReadableStream<Uint8Array>({
        start(c) {
          push = (s) => c.enqueue(encoder.encode(s));
          close = () => {
            try {
              c.close();
            } catch {
              // reader.cancel() already closed controller on overload abort
            }
          };
        },
      });
      const out: Array<Record<string, unknown>> = [];
      const serve = serveMcpStdio(server, input, async (line) => {
        await writeGate.promise;
        out.push(JSON.parse(line) as Record<string, unknown>);
      });
      push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      await Bun.sleep(10);
      push(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow_commit" } })}\n`,
      );
      await started.promise;
      let flood = "";
      for (let i = 0; i < 50; i++) {
        const id = i + 10;
        flood += `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "slow_commit" } })}\n`;
        flood += `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`;
      }
      push(flood);
      await Bun.sleep(20);
      push(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`,
      );
      close();
      await Bun.sleep(30);
      expect(aborted).toBe(true);
      expect(committed).toBe(false);
      writeGate.resolve();
      const res = await serve;
      expect(res).toEqual({ complete: true, truncatedFrame: false });
      const id2 = out.find((m) => m.id === 2);
      expect((id2?.error as { code?: number } | undefined)?.code).toBe(-32000);
    }

    // 3. P2 #1: Reverse order (8 ordinary admitted FIRST, then 8 control responses fill output,
    //    AND 8x 1 MiB ordinary responses with 0 control) MUST stay strictly within (8 msgs, 4 MiB).
    const { StdioOutputQueue } = await import("../src/server/stdio-queue.ts");
    const origEnqueueSerialized = StdioOutputQueue.prototype.enqueueSerialized;
    let measuredQueue: InstanceType<typeof StdioOutputQueue> | null = null;
    StdioOutputQueue.prototype.enqueueSerialized = function (...args) {
      measuredQueue = this;
      return origEnqueueSerialized.apply(this, args);
    };
    try {
      for (const [size, ctrl] of [
        [50, 8],
        [1024 * 1024, 8],
        [1024 * 1024, 0],
        [50, 0],
      ] as const) {
        measuredQueue = null;
        const execGate = Promise.withResolvers<void>();
        const writeGate = Promise.withResolvers<void>();
        const payload = "x".repeat(size);
        const tool: McpToolRegistration = {
          name: "rev_cap",
          pluginId: "test",
          description: "Returns sized payload",
          inputJsonSchema: { type: "object" },
          execute: async () => {
            await execGate.promise;
            return payload;
          },
        };
        const server = new McpProtocolServer({ mcp: createFakeMcpRegistry([tool]) });
        let push!: (s: string) => void;
        let close!: () => void;
        const input = new ReadableStream<Uint8Array>({
          start(c) {
            push = (s) => c.enqueue(encoder.encode(s));
            close = () => {
              try {
                c.close();
              } catch {
                // reader.cancel() already closed controller on overload abort
              }
            };
          },
        });
        const outIds: Array<unknown> = [];
        const serve = serveMcpStdio(server, input, async (line) => {
          await writeGate.promise;
          outIds.push((JSON.parse(line) as { id?: unknown }).id);
        });
        push(
          Array.from(
            { length: 8 },
            (_, i) =>
              `${JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "rev_cap" } })}\n`,
          ).join(""),
        );
        await Bun.sleep(20);
        if (ctrl > 0) {
          push(
            Array.from(
              { length: ctrl },
              (_, i) =>
                `${JSON.stringify({ jsonrpc: "2.0", id: i + 10, method: "tools/call", params: { name: "rev_cap" } })}\n` +
                `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: i + 10 } })}\n`,
            ).join(""),
          );
          await Bun.sleep(20);
        }
        execGate.resolve();
        await Bun.sleep(40);
        const q = measuredQueue as InstanceType<typeof StdioOutputQueue> | null;
        expect(q).not.toBeNull();
        expect(q?.pendingCount ?? 999).toBeLessThanOrEqual(8);
        expect(q?.pendingBytes ?? Number.MAX_SAFE_INTEGER).toBeLessThanOrEqual(4 * 1024 * 1024);
        close();
        writeGate.resolve();
        const res = await serve;
        expect(res).toEqual({ complete: true, truncatedFrame: false });
        expect(outIds).toHaveLength(8 + ctrl);
      }
    } finally {
      StdioOutputQueue.prototype.enqueueSerialized = origEnqueueSerialized;
    }

    // 4. P2 #2: Full ordinary queue still emits -32700 (parse error), -32600 ({} invalid request),
    //    -32000 (overloaded request), and keeps valid notifications silent — even after 40 droppable cancels!
    {
      const writeGate = Promise.withResolvers<void>();
      const server = new McpProtocolServer({ mcp: createFakeMcpRegistry([]) });
      let push!: (s: string) => void;
      let close!: () => void;
      const input = new ReadableStream<Uint8Array>({
        start(c) {
          push = (s) => c.enqueue(encoder.encode(s));
          close = () => {
            try {
              c.close();
            } catch {
              // reader.cancel() already closed controller on overload abort
            }
          };
        },
      });
      const out: Array<Record<string, unknown>> = [];
      const serve = serveMcpStdio(
        server,
        input,
        async (line) => {
          await writeGate.promise;
          out.push(JSON.parse(line) as Record<string, unknown>);
        },
        {
          maxInFlightRequests: 1,
          maxPendingOutputMessages: 1,
          maxQueuedRequests: 4,
          maxControlOutputMessages: 6,
          drainTimeoutMs: 1_500,
        },
      );
      push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      await Bun.sleep(10);
      // Fill ordinary queue (4) + flood 10 droppable cancels to fill control buffer
      let batch = "";
      for (let i = 2; i <= 5; i++) {
        batch += `${JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" })}\n`;
      }
      for (let i = 100; i < 110; i++) {
        batch += `${JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" })}\n`;
        batch += `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: i } })}\n`;
      }
      push(batch);
      await Bun.sleep(15);
      push(
        `{invalid-json\n{}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 998, method: "ping" })}\n`,
      );
      close();
      writeGate.resolve();
      const res = await serve;
      expect(res).toEqual({ complete: true, truncatedFrame: false });
      const errs = out.filter((m) => "error" in m);
      expect(
        errs.some(
          (m) => m.id === null && (m.error as { code?: number } | undefined)?.code === -32700,
        ),
      ).toBe(true);
      expect(
        errs.some(
          (m) => m.id === null && (m.error as { code?: number } | undefined)?.code === -32600,
        ),
      ).toBe(true);
      expect(
        errs.some(
          (m) => m.id === 998 && (m.error as { code?: number } | undefined)?.code === -32000,
        ),
      ).toBe(true);
    }
  });

  test("R9 P1 & P2 #1/#2: handles split/combined overload-flood cancel, aborts active calls on full saturation, stays O(n) on 1500 pings, and enforces 256KiB control byte budget", async () => {
    const encoder = new TextEncoder();

    // 1. P1: Async tool lookup cancel across 294/295/296 pings (both combined & split) + 650 full-saturation overload termination
    for (const split of [false, true]) {
      for (const pings of [294, 295, 296, 650]) {
        let starts = 0;
        const gate = Promise.withResolvers<void>();
        const writer = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const tool: McpToolRegistration = {
          name: "r9_lookup",
          pluginId: "test",
          description: "Must never execute",
          inputJsonSchema: { type: "object" },
          execute: async () => {
            starts++;
            return "EXECUTED";
          },
        };
        const server = new McpProtocolServer({
          mcp: createFakeMcpRegistry([]),
          resolveScopedTools: async () => {
            entered.resolve();
            await gate.promise;
            return [tool];
          },
        });
        let push!: (s: string) => void;
        let close!: () => void;
        const input = new ReadableStream<Uint8Array>({
          start(c) {
            push = (s) => c.enqueue(encoder.encode(s));
            close = () => {
              try {
                c.close();
              } catch {
                // reader.cancel() already closed controller on overload abort
              }
            };
          },
        });
        const out: Array<Record<string, unknown>> = [];
        const serve = serveMcpStdio(server, input, async (line, writeSignal) => {
          await new Promise<void>((r) => {
            writer.promise.then(r, r);
            writeSignal?.addEventListener("abort", () => r(), { once: true });
          });
          if (!writeSignal?.aborted) out.push(JSON.parse(line) as Record<string, unknown>);
        });
        push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
        await Bun.sleep(15);
        push(
          `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "r9_lookup" } })}\n`,
        );
        await entered.promise;
        const batch = Array.from(
          { length: pings },
          (_, i) => `${JSON.stringify({ jsonrpc: "2.0", id: i + 10, method: "ping" })}\n`,
        ).join("");
        const cancel2 = `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`;
        push(split ? batch : batch + cancel2);
        if (split) {
          await Bun.sleep(15);
          if (pings < 600) push(cancel2);
        }
        await Bun.sleep(25);
        expect(server.activeCallCount).toBe(0);
        gate.resolve();
        await Bun.sleep(25);
        expect(starts).toBe(0);
        close();
        writer.resolve();
        const res = await serve;
        if (pings >= 600) {
          expect(res.complete).toBe(false);
          expect(res.reason).toContain("overloaded");
        } else {
          expect(res).toEqual({ complete: true, truncatedFrame: false });
          const id2 = out.find((m) => m.id === 2);
          expect((id2?.error as { code?: number } | undefined)?.code).toBe(-32000);
        }
      }
    }

    // 2. P2 #1: O(n) parse-once performance on 1500 pings (exact 1756 JSON.parse calls, fast event-loop tick)
    {
      const n = 1500;
      const batch = encoder.encode(
        Array.from(
          { length: n },
          (_, id) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`,
        ).join(""),
      );
      const input = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(batch);
          c.close();
        },
      });
      const mcp = new McpProtocolServer({ mcp: createFakeMcpRegistry([]) });
      let frames = 0;
      let parsed = 0;
      const origParse = JSON.parse;
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parsed++;
        return origParse(...args);
      }) as typeof JSON.parse;
      const t0 = performance.now();
      const tickP = new Promise<number>((resolve) =>
        setTimeout(() => resolve(performance.now() - t0), 0),
      );
      try {
        const res = await serveMcpStdio(mcp, input, () => {
          frames++;
        });
        expect(res).toEqual({ complete: true, truncatedFrame: false });
      } finally {
        JSON.parse = origParse;
      }
      const tickMs = await tickP;
      expect(frames).toBe(n);
      expect(parsed).toBe(n + 256);
      expect(tickMs).toBeLessThan(250);
    }

    // 3. P2 #2: ControlResponseBuffer strictly respects 256 KiB byte budget for hard errors
    const { ControlResponseBuffer } = await import("../src/server/stdio-classify.ts");
    const origPush = ControlResponseBuffer.prototype.push;
    let maxObservedBytes = 0;
    ControlResponseBuffer.prototype.push = function (...args) {
      const ok = origPush.apply(this, args);
      if (this.bytes > maxObservedBytes) maxObservedBytes = this.bytes;
      return ok;
    };
    try {
      for (const kb of [120, 129, 160, 224]) {
        maxObservedBytes = 0;
        const gate = Promise.withResolvers<void>();
        let push!: (s: string) => void;
        let close!: () => void;
        const input = new ReadableStream<Uint8Array>({
          start(c) {
            push = (s) => c.enqueue(encoder.encode(s));
            close = () => {
              try {
                c.close();
              } catch {
                // reader.cancel() already closed controller on overload abort
              }
            };
          },
        });
        const mcp = new McpProtocolServer({ mcp: createFakeMcpRegistry([]) });
        let lines = 0;
        const serve = serveMcpStdio(mcp, input, async (line) => {
          await gate.promise;
          JSON.parse(line);
          lines++;
        });
        const req = (id: string | number) =>
          `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`;
        push(Array.from({ length: 8 }, (_, i) => req(i)).join(""));
        await Bun.sleep(20);
        push(
          Array.from({ length: 256 }, (_, i) => req(i + 10)).join("") +
            req("a".repeat(kb * 1024)) +
            req("b".repeat(kb * 1024)),
        );
        await Bun.sleep(25);
        expect(maxObservedBytes).toBeLessThanOrEqual(256 * 1024);
        close();
        gate.resolve();
        const res = await serve;
        expect(res).toEqual({ complete: true, truncatedFrame: false });
        expect(lines).toBe(266);
        expect(maxObservedBytes).toBeLessThanOrEqual(256 * 1024);
      }
    } finally {
      ControlResponseBuffer.prototype.push = origPush;
    }
  });

  test("R10 P1 #1 & P2: releases cancelled/dequeued input payloads immediately and enforces 2MiB parsedQueue budget", async () => {
    const { IndexedInputQueue } = await import("../src/server/stdio-queue.ts");
    const encoder = new TextEncoder();

    // 1. Direct IndexedInputQueue physical storage: cancelled & shifted items release references immediately
    const q = new IndexedInputQueue<{ raw: string }>();
    const headPayload = { raw: "head-item" };
    q.push(headPayload, 9, 1);
    const cancelledRefs: Array<WeakRef<{ raw: string }>> = [];
    for (let i = 0; i < 512; i++) {
      const id = 1000 + i;
      const item = { raw: "x".repeat(65_536) };
      cancelledRefs.push(new WeakRef(item));
      q.push(item, 65_536, id);
      expect(q.cancelById(id)).toBe(true);
    }
    const retainedAfterCancel = Array.from(q);
    expect(retainedAfterCancel.length).toBe(1);
    expect(retainedAfterCancel[0]).toBe(headPayload);
    expect(q.length).toBe(1);
    expect(q.bytes).toBe(9);
    expect(q.shift()).toBe(headPayload);
    expect(Array.from(q).length).toBe(0);
    expect(q.length).toBe(0);
    expect(q.bytes).toBe(0);

    // Sequential 1.5 MiB push+shift retains zero items after drain
    const shiftedRefs: Array<WeakRef<{ raw: string }>> = [];
    for (let i = 0; i < 24; i++) {
      const item = { raw: "y".repeat(1_536 * 1024) };
      shiftedRefs.push(new WeakRef(item));
      q.push(item, 1_536 * 1024, i + 1);
      expect(q.shift()).toBe(item);
      expect(Array.from(q).length).toBe(0);
      expect(q.bytes).toBe(0);
    }
    Bun.gc(true);
    await Bun.sleep(10);
    Bun.gc(true);
    const aliveCancelled = cancelledRefs.filter((r) => r.deref() !== undefined).length;
    const aliveShifted = shiftedRefs.filter((r) => r.deref() !== undefined).length;
    expect(aliveCancelled).toBeLessThan(512);
    expect(aliveShifted).toBeLessThan(24);

    // 2. Real serveMcpStdio(): fixed-head cancel bursts in both pendingOrdinary and parsedQueue,
    //    plus 2x 1.5 MiB parsedQueue byte budget, single 2.5 MiB exception, and 24x 1.5 MiB normal drain
    const queues = new Map<
      "ordinary" | "parsed",
      InstanceType<typeof IndexedInputQueue<unknown>>
    >();
    const origPush = IndexedInputQueue.prototype.push;
    IndexedInputQueue.prototype.push = function (...args) {
      queues.set(
        typeof args[0] === "string" ? "ordinary" : "parsed",
        this as InstanceType<typeof IndexedInputQueue<unknown>>,
      );
      return origPush.apply(this, args);
    };
    const retainedRawBytes = (queue: InstanceType<typeof IndexedInputQueue<unknown>>): number => {
      let total = 0;
      for (const item of queue) {
        if (typeof item === "string") {
          total += Buffer.byteLength(item, "utf8");
        } else if (item && typeof item === "object" && "raw" in item) {
          total += Buffer.byteLength(String((item as { raw: string }).raw), "utf8");
        }
      }
      return total;
    };
    const mkLine = (obj: Record<string, unknown>) =>
      `${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`;
    const mkPing = (id: number, padLen = 0) =>
      mkLine({ id, method: "ping", params: padLen > 0 ? { pad: "x".repeat(padLen) } : {} });
    const mkCancel = (requestId: number) =>
      mkLine({ method: "notifications/cancelled", params: { requestId } });

    try {
      for (const mode of ["ordinary", "parsed", "budget", "single_large"] as const) {
        queues.clear();
        const gate = Promise.withResolvers<void>();
        let push!: (s: string) => void;
        let close!: () => void;
        const input = new ReadableStream<Uint8Array>({
          start(c) {
            push = (s) => c.enqueue(encoder.encode(s));
            close = () => c.close();
          },
        });
        const mcp = new McpProtocolServer({ mcp: createFakeMcpRegistry([]) });
        let responses = 0;
        const serve = serveMcpStdio(mcp, input, async (line) => {
          await gate.promise;
          JSON.parse(line);
          responses++;
        });
        push(Array.from({ length: 8 }, (_, i) => mkPing(i)).join(""));
        await Bun.sleep(20);
        const preload = mode === "ordinary" ? 1 : mode === "parsed" ? 289 : 288;
        push(Array.from({ length: preload }, (_, i) => mkPing(i + 10)).join(""));
        await Bun.sleep(20);

        if (mode === "ordinary" || mode === "parsed") {
          for (let round = 1; round <= 4; round++) {
            let chunk = "";
            for (let j = 0; j < 128; j++) {
              const id = 1000 + round * 128 + j;
              chunk += mkPing(id, 65_536) + mkCancel(id);
            }
            push(chunk);
            await Bun.sleep(25);
            const target = queues.get(mode);
            expect(target).toBeDefined();
            if (target) {
              expect(target.length).toBe(1);
              expect(Array.from(target).length).toBe(1);
              expect(retainedRawBytes(target)).toBeLessThan(256);
            }
          }
          close();
          gate.resolve();
          expect(await serve).toEqual({ complete: true, truncatedFrame: false });
          expect(responses).toBe(mode === "ordinary" ? 41 : 297);
        } else if (mode === "budget") {
          push(mkPing(3001, 1_536 * 1024));
          await Bun.sleep(20);
          push(mkPing(3002, 1_536 * 1024));
          await Bun.sleep(20);
          const parsedQ = queues.get("parsed");
          expect(parsedQ).toBeDefined();
          if (parsedQ) {
            expect(parsedQ.length).toBe(1);
            expect(parsedQ.bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
            expect(retainedRawBytes(parsedQ)).toBeLessThanOrEqual(2 * 1024 * 1024);
          }
          close();
          gate.resolve();
          expect(await serve).toEqual({ complete: true, truncatedFrame: false });
          expect(responses).toBe(298);
        } else {
          // Single >2MiB request into empty parsedQueue still allowed and completes cleanly
          push(mkPing(4001, 2_560 * 1024));
          await Bun.sleep(20);
          const parsedQ = queues.get("parsed");
          expect(parsedQ?.length).toBe(1);
          close();
          gate.resolve();
          expect(await serve).toEqual({ complete: true, truncatedFrame: false });
          expect(responses).toBe(297);
        }
      }

      // 3. Normal sequential 1.5 MiB requests retain 0 items/bytes in pendingOrdinary after drain
      queues.clear();
      let pushSeq!: (s: string) => void;
      let closeSeq!: () => void;
      let ready = Promise.withResolvers<void>();
      let seqResponses = 0;
      const seqInput = new ReadableStream<Uint8Array>({
        start(c) {
          pushSeq = (s) => c.enqueue(encoder.encode(s));
          closeSeq = () => c.close();
        },
      });
      const seqMcp = new McpProtocolServer({ mcp: createFakeMcpRegistry([]) });
      const seqServe = serveMcpStdio(seqMcp, seqInput, (line) => {
        JSON.parse(line);
        seqResponses++;
        ready.resolve();
      });
      for (let n = 1; n <= 24; n++) {
        ready = Promise.withResolvers<void>();
        pushSeq(mkPing(n, 1_536 * 1024));
        await ready.promise;
        if (n % 8 === 0) {
          const ordQ = queues.get("ordinary");
          expect(ordQ).toBeDefined();
          if (ordQ) {
            expect(ordQ.length).toBe(0);
            expect(ordQ.bytes).toBe(0);
            expect(Array.from(ordQ).length).toBe(0);
            expect(retainedRawBytes(ordQ)).toBe(0);
          }
        }
      }
      closeSeq();
      expect(await seqServe).toEqual({ complete: true, truncatedFrame: false });
      expect(seqResponses).toBe(24);
    } finally {
      IndexedInputQueue.prototype.push = origPush;
    }
  });

  test("R10 P1 #2: isolates stdio session identity, exact session cancellation, per-session overload, and transport abort signal", async () => {
    const encoder = new TextEncoder();
    const mkLine = (obj: Record<string, unknown>) =>
      `${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`;
    const toolCallReq = mkLine({ id: 2, method: "tools/call", params: { name: "record" } });
    const flood650 = Array.from({ length: 650 }, (_, i) =>
      mkLine({ id: i + 10, method: "ping" }),
    ).join("");

    // 1. Exact session matching in McpProtocolServer (no string-prefix bleed between "alpha" and "alpha:other")
    {
      const executed: string[] = [];
      const gate = Promise.withResolvers<void>();
      let lookups = 0;
      const allEntered = Promise.withResolvers<void>();
      const server = new McpProtocolServer({
        mcp: createFakeMcpRegistry([]),
        resolveScopedTools: async (scope) => {
          lookups++;
          if (lookups === 4) allEntered.resolve();
          await gate.promise;
          return [
            {
              pluginId: "r10",
              name: "record",
              description: "Record tool",
              inputJsonSchema: { type: "object" },
              execute: async () => {
                executed.push(scope.sessionId ?? "");
                return `OK:${scope.sessionId}`;
              },
            },
          ];
        },
      });

      const pAlpha = server.handleRawJson(toolCallReq, { sessionId: "alpha" });
      const pPrefix = server.handleRawJson(toolCallReq, { sessionId: "alpha:other" });
      const pNested = server.handleRawJson(toolCallReq, { sessionId: "alpha:n:2" });
      const pBeta = server.handleRawJson(toolCallReq, { sessionId: "beta" });
      await allEntered.promise;

      expect(server.activeCallCount).toBe(4);
      expect(server.activeCallCountForSession("alpha")).toBe(1);
      expect(server.activeCallCountForSession("alpha:other")).toBe(1);
      expect(server.activeCallCountForSession("alpha:n:2")).toBe(1);
      expect(server.activeCallCountForSession("beta")).toBe(1);

      server.cancelSession("alpha", "alpha closed");
      await Bun.sleep(15);
      expect(server.activeCallCount).toBe(3);
      expect(server.activeCallCountForSession("alpha")).toBe(0);
      expect(server.activeCallCountForSession("alpha:other")).toBe(1);
      expect(server.activeCallCountForSession("alpha:n:2")).toBe(1);
      expect(server.activeCallCountForSession("beta")).toBe(1);

      gate.resolve();
      const [rAlpha, rPrefix, rNested, rBeta] = await Promise.all([
        pAlpha,
        pPrefix,
        pNested,
        pBeta,
      ]);
      expect(rAlpha?.error?.code).toBe(-32000);
      expect((rPrefix?.result as { content: Array<{ text: string }> })?.content[0]?.text).toBe(
        "OK:alpha:other",
      );
      expect((rNested?.result as { content: Array<{ text: string }> })?.content[0]?.text).toBe(
        "OK:alpha:n:2",
      );
      expect((rBeta?.result as { content: Array<{ text: string }> })?.content[0]?.text).toBe(
        "OK:beta",
      );
      expect(executed.sort()).toEqual(["alpha:n:2", "alpha:other", "beta"]);
      expect(server.activeCallCount).toBe(0);
    }

    // 2. serveMcpStdio across static scope, dynamic resolveScope (fixed & drifting sessionId),
    //    shared server unrelated/prefix sessions, and simultaneous active prefix sessions
    for (const mode of [
      "scope",
      "resolve",
      "resolve_drifting",
      "none",
      "unrelated",
      "prefix",
      "prefix_both_active",
    ] as const) {
      let stdioStarts = 0;
      let siblingStarts = 0;
      let dynamicSeq = 0;
      const enteredStdio = Promise.withResolvers<void>();
      const enteredSibling = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const writeGate = Promise.withResolvers<void>();

      const server = new McpProtocolServer({
        mcp: createFakeMcpRegistry([]),
        resolveScopedTools: async (scope) => {
          const isSibling = scope.sessionId === "beta" || scope.sessionId === "alpha:other";
          if (isSibling) enteredSibling.resolve();
          else enteredStdio.resolve();
          await gate.promise;
          return [
            {
              pluginId: "r10",
              name: "record",
              description: "Record tool",
              inputJsonSchema: { type: "object" },
              execute: async () => {
                if (isSibling) siblingStarts++;
                else stdioStarts++;
                return "EXECUTED";
              },
            },
          ];
        },
      });

      let push!: (s: string) => void;
      let close!: () => void;
      const input = new ReadableStream<Uint8Array>({
        start(c) {
          push = (s) => c.enqueue(encoder.encode(s));
          close = () => {
            try {
              c.close();
            } catch {
              // already cancelled on overload abort
            }
          };
        },
      });

      let frames = 0;
      const stdioOptions =
        mode === "resolve"
          ? { resolveScope: () => ({ sessionId: "alpha" }) }
          : mode === "resolve_drifting"
            ? { resolveScope: () => ({ sessionId: `dyn-${++dynamicSeq}` }) }
            : { scope: { sessionId: "alpha" } };

      const serve = serveMcpStdio(
        server,
        input,
        async (_line, writeSignal) => {
          await writeGate.promise;
          if (!writeSignal?.aborted) frames++;
        },
        stdioOptions,
      );

      let siblingPromise: Promise<unknown> | undefined;
      if (mode === "unrelated" || mode === "prefix" || mode === "prefix_both_active") {
        siblingPromise = server.handleRawJson(toolCallReq, {
          sessionId: mode === "unrelated" ? "beta" : "alpha:other",
        });
        await enteredSibling.promise;
      }
      if (
        mode === "scope" ||
        mode === "resolve" ||
        mode === "resolve_drifting" ||
        mode === "prefix_both_active"
      ) {
        push(toolCallReq);
        await enteredStdio.promise;
      }

      push(flood650);
      close();
      await Bun.sleep(25);

      const activeBeforeRelease = server.activeCallCount;
      writeGate.resolve();
      const result = await serve;
      const stdioStartsBeforeRelease = stdioStarts;
      gate.resolve();
      const siblingResult = (await siblingPromise) as {
        result?: { content?: Array<{ text?: string }> };
      } | null;
      await Bun.sleep(25);

      if (mode === "scope" || mode === "resolve" || mode === "resolve_drifting") {
        expect(result.complete).toBe(false);
        expect(result.reason).toContain("overloaded");
        expect(activeBeforeRelease).toBe(0);
        expect(stdioStartsBeforeRelease).toBe(0);
        expect(stdioStarts).toBe(0);
        expect(frames).toBe(0);
      } else if (mode === "prefix_both_active") {
        // Transport "alpha" aborts its own tool call without affecting sibling "alpha:other"
        expect(result.complete).toBe(false);
        expect(result.reason).toContain("overloaded");
        expect(activeBeforeRelease).toBe(1);
        expect(stdioStarts).toBe(0);
        expect(siblingStarts).toBe(1);
        expect(siblingResult?.result?.content?.[0]?.text).toBe("EXECUTED");
      } else {
        // none / unrelated / prefix: transport has 0 active calls -> streams all 650 pings intact
        expect(result).toEqual({ complete: true, truncatedFrame: false });
        expect(frames).toBe(650);
        expect(stdioStarts).toBe(0);
        if (siblingPromise) {
          expect(siblingStarts).toBe(1);
          expect(siblingResult?.result?.content?.[0]?.text).toBe("EXECUTED");
        }
      }
      expect(server.activeCallCount).toBe(0);
    }

    // 3. Drifting resolveScope still routes notifications/cancelled to the transport's unified sessionId
    {
      let seq = 0;
      let starts = 0;
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const server = new McpProtocolServer({
        mcp: createFakeMcpRegistry([]),
        resolveScopedTools: async () => {
          entered.resolve();
          await gate.promise;
          return [
            {
              pluginId: "r10",
              name: "record",
              description: "Record tool",
              inputJsonSchema: { type: "object" },
              execute: async () => {
                starts++;
                return "EXECUTED";
              },
            },
          ];
        },
      });
      let push!: (s: string) => void;
      let close!: () => void;
      const input = new ReadableStream<Uint8Array>({
        start(c) {
          push = (s) => c.enqueue(encoder.encode(s));
          close = () => c.close();
        },
      });
      const responses: Array<Record<string, unknown>> = [];
      const serve = serveMcpStdio(
        server,
        input,
        (line) => {
          responses.push(JSON.parse(line) as Record<string, unknown>);
        },
        { resolveScope: () => ({ sessionId: `ephemeral-${++seq}` }) },
      );
      push(toolCallReq);
      await entered.promise;
      push(mkLine({ method: "notifications/cancelled", params: { requestId: 2 } }));
      await Bun.sleep(20);
      expect(server.activeCallCount).toBe(0);
      gate.resolve();
      close();
      expect(await serve).toEqual({ complete: true, truncatedFrame: false });
      expect(starts).toBe(0);
      expect(responses).toHaveLength(1);
      expect((responses[0]?.error as { code?: number })?.code).toBe(-32000);
    }
  });

  test("R11 P1: never invokes tool.execute() after cancellation or overload abort across microtask boundary", async () => {
    const { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import(
      "node:fs"
    );
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r11-"));
    const logPath = join(dir, "side-effect.log");
    const encoder = new TextEncoder();
    const mkLine = (obj: Record<string, unknown>) =>
      `${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`;
    const callLine = mkLine({ id: 7, method: "tools/call", params: { name: "record" } });
    const cancelLine = mkLine({ method: "notifications/cancelled", params: { requestId: 7 } });
    const overloadBatch = Array.from({ length: 650 }, (_, i) =>
      mkLine({ id: i + 100, method: "ping" }),
    ).join("");

    try {
      for (const mode of ["global", "scoped"] as const) {
        for (const event of ["cancel", "overload"] as const) {
          const triggerText = event === "cancel" ? cancelLine : overloadBatch;
          for (const pieces of [1, 2, 3, 4, 5] as const) {
            const chunks = [
              callLine,
              ...Array.from({ length: pieces }, (_, i) =>
                triggerText.slice(i * 8, i === pieces - 1 ? undefined : (i + 1) * 8),
              ),
            ];
            expect(chunks.join("")).toBe(callLine + triggerText);

            writeFileSync(logPath, "");
            let invokeCount = 0;
            const tool: McpToolRegistration = {
              pluginId: "r11",
              name: "record",
              description: "Records entry and abort status as side effect",
              inputJsonSchema: { type: "object" },
              execute: async (_args, ctx) => {
                invokeCount++;
                appendFileSync(logPath, ctx?.signal?.aborted ? "entered-aborted" : "entered-live");
                return "done";
              },
            };

            const server = new McpProtocolServer({
              mcp: createFakeMcpRegistry(mode === "global" ? [tool] : []),
              resolveScopedTools: mode === "scoped" ? async () => [tool] : undefined,
            });
            const input = new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of chunks) {
                  controller.enqueue(encoder.encode(chunk));
                }
                controller.close();
              },
            });
            const out: Array<Record<string, unknown>> = [];
            const res = await serveMcpStdio(server, input, (line) => {
              out.push(JSON.parse(line) as Record<string, unknown>);
            });

            const sideEffect = readFileSync(logPath, "utf8");
            // Invariant across ALL chunkings: execute() must NEVER be entered with an already-aborted signal!
            expect(sideEffect).not.toContain("entered-aborted");
            expect(server.activeCallCount).toBe(0);

            // Specifically assert the 4 exact microtask-race regression boundaries:
            // global + cancel/overload at pieces=2 and scoped + cancel/overload at pieces=4
            const isTargetRace =
              (mode === "global" && pieces === 2) || (mode === "scoped" && pieces === 4);
            if (isTargetRace) {
              expect(invokeCount).toBe(0);
              expect(sideEffect).toBe("");
              if (event === "cancel") {
                expect(res).toEqual({ complete: true, truncatedFrame: false });
                const reply = out.find((m) => m.id === 7);
                expect((reply?.error as { code?: number })?.code).toBe(-32000);
              } else {
                expect(res.complete).toBe(false);
                expect(res.reason).toContain("overloaded");
              }
            }
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
