import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { format } from "node:util";
import { createKernel } from "@agentx/kernel";
import {
  type McpBridgeRuntimeService,
  type McpCallScope,
  serveMcpStdio,
} from "@agentx/plugin-mcp-bridge";
import { getMcpCliBuiltinPlugins, loadMcpToolLocalPlugins } from "./builtins.ts";

type OrgRole = "owner" | "admin" | "member";

export interface McpCommandIO {
  input?: ReadableStream<Uint8Array>;
  writeOut?: (text: string) => void;
  writeErr?: (text: string) => void;
  signal?: AbortSignal;
}

const VALID_ROLES = new Set<OrgRole>(["owner", "admin", "member"]);

function stdinToReadableStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const onData = (chunk: Buffer | Uint8Array | string) => {
        const bytes =
          typeof chunk === "string"
            ? new TextEncoder().encode(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        controller.enqueue(bytes);
      };
      const onEnd = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      const onError = (err: Error) => {
        cleanup();
        try {
          controller.error(err);
        } catch {
          // already errored
        }
      };
      const cleanup = () => {
        process.stdin.off("data", onData);
        process.stdin.off("end", onEnd);
        process.stdin.off("close", onEnd);
        process.stdin.off("error", onError);
      };
      process.stdin.on("data", onData);
      process.stdin.on("end", onEnd);
      process.stdin.on("close", onEnd);
      process.stdin.on("error", onError);
      process.stdin.resume();
    },
    cancel() {
      process.stdin.pause();
    },
  });
}

export async function runMcpCommand(args: string[], io: McpCommandIO = {}): Promise<number> {
  const writeOut = io.writeOut ?? ((s: string) => process.stdout.write(s));
  const writeErr = io.writeErr ?? ((s: string) => process.stderr.write(s));

  let dataDir = process.env.AGENTX_DATA_DIR ?? join(homedir(), ".agentx-v2");
  let dbPath = process.env.AGENTX_DB_PATH ?? "";
  let pluginsDir = "";
  let orgId = process.env.AGENTX_ORG_ID?.trim() || undefined;
  let projectId = process.env.AGENTX_PROJECT_ID?.trim() || undefined;
  let agentId = process.env.AGENTX_AGENT_ID?.trim() || undefined;
  let workspaceId = process.env.AGENTX_WORKSPACE_ID?.trim() || undefined;
  let role: OrgRole = "member";
  let timeoutMs: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      writeErr(
        "Usage: agentx mcp [--db <path>] [--data-dir <dir>] [--org <orgId>] [--project <projectId>] [--agent <agentId>] [--workspace <workspaceId>] [--role member|admin|owner] [--plugins-dir <dir>] [--timeout-ms <ms>]\n",
      );
      return 0;
    }
    if (a === "--db" && args[i + 1]) {
      dbPath = args[++i] ?? dbPath;
    } else if (a === "--data-dir" && args[i + 1]) {
      dataDir = args[++i] ?? dataDir;
    } else if (a === "--plugins-dir" && args[i + 1]) {
      pluginsDir = args[++i] ?? pluginsDir;
    } else if (a === "--org" && args[i + 1]) {
      orgId = args[++i]?.trim() || undefined;
    } else if (a === "--project" && args[i + 1]) {
      projectId = args[++i]?.trim() || undefined;
    } else if (a === "--agent" && args[i + 1]) {
      agentId = args[++i]?.trim() || undefined;
    } else if (a === "--workspace" && args[i + 1]) {
      workspaceId = args[++i]?.trim() || undefined;
    } else if (a === "--role" && args[i + 1]) {
      const candidate = args[++i]?.trim() as OrgRole;
      if (!VALID_ROLES.has(candidate)) {
        writeErr(`Invalid --role value: ${String(candidate)}\n`);
        return 2;
      }
      role = candidate;
    } else if (a === "--timeout-ms" && args[i + 1]) {
      const parsed = Number(args[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        writeErr("Invalid --timeout-ms value\n");
        return 2;
      }
      timeoutMs = Math.floor(parsed);
    } else {
      writeErr(`Unknown mcp option: ${a}\n`);
      return 2;
    }
  }

  if (!dbPath) dbPath = join(dataDir, "agentx.db");
  if (!pluginsDir) pluginsDir = join(dataDir, "plugins");

  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  // Keep stdout 100% pure JSON-RPC 2.0 NDJSON: route kernel logger & console output to stderr.
  const formatLog = (level: string, msg: string, meta?: Record<string, unknown>) => {
    const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
    writeErr(`[agentx-mcp:${level}] ${msg}${suffix}\n`);
  };
  const stderrLogger = {
    debug: (msg: string, meta?: Record<string, unknown>) => formatLog("debug", msg, meta),
    info: (msg: string, meta?: Record<string, unknown>) => formatLog("info", msg, meta),
    warn: (msg: string, meta?: Record<string, unknown>) => formatLog("warn", msg, meta),
    error: (msg: string, meta?: Record<string, unknown>) => formatLog("error", msg, meta),
  };

  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    debug: console.debug,
  };
  const redirectConsole = (...items: unknown[]) => {
    writeErr(`${format(...items)}\n`);
  };
  console.log = redirectConsole;
  console.info = redirectConsole;
  console.warn = redirectConsole;
  console.debug = redirectConsole;

  // Register shutdown signals BEFORE starting any plugin or spawning any downstream child
  // so SIGTERM/SIGINT/AbortSignal during startup cleanly cancels handshakes and reaps process groups.
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  const onSigInt = () => controller.abort();
  const onSigTerm = () => controller.abort();

  if (io.signal) {
    if (io.signal.aborted) controller.abort();
    else io.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);

  // Open bare Kernel WITHOUT background workers (scheduled-tasks, notifications, metrics, runtimes).
  let kernel: ReturnType<typeof createKernel> | null = null;

  try {
    if (controller.signal.aborted) return 0;
    kernel = createKernel({ dbPath, logger: stderrLogger });
    // Validate requested scope flags BEFORE registering/starting MCP bridge & downstream processes
    if (projectId) {
      const project = kernel.chat.getProject(projectId);
      if (!project) {
        writeErr(`Project not found: ${projectId}\n`);
        return 2;
      }
      if (orgId && project.orgId !== orgId) {
        writeErr(`Project ${projectId} does not belong to organization ${orgId}\n`);
        return 2;
      }
      orgId = project.orgId;
      if (!workspaceId) {
        workspaceId = project.workspaceId;
      }
    }

    if (agentId) {
      const agent = kernel.chat.getAgent(agentId);
      if (!agent) {
        writeErr(`Agent not found: ${agentId}\n`);
        return 2;
      }
      if (orgId && agent.orgId !== orgId) {
        writeErr(`Agent ${agentId} does not belong to organization ${orgId}\n`);
        return 2;
      }
      orgId = agent.orgId;
    }

    let workspacePath: string | undefined;
    if (workspaceId) {
      const ws = kernel.chat.getWorkspace(workspaceId);
      if (!ws) {
        writeErr(`Workspace not found: ${workspaceId}\n`);
        return 2;
      }
      if (orgId && ws.orgId !== orgId) {
        writeErr(`Workspace ${workspaceId} does not belong to organization ${orgId}\n`);
        return 2;
      }
      orgId = ws.orgId;
      if (existsSync(ws.path)) {
        const real = realpathSync(ws.path);
        if (statSync(real).isDirectory()) {
          workspacePath = real;
        }
      }
    }

    // Register ONLY mcp-bridge (scoped to validated org/project) + local MCP tool plugins
    for (const plugin of getMcpCliBuiltinPlugins({
      dbPath,
      dataDir,
      scopeFilter: { orgId, projectId },
      startupSignal: controller.signal,
    })) {
      kernel.engine.register(plugin);
    }
    const localMcpPlugins = await loadMcpToolLocalPlugins(pluginsDir);
    if (controller.signal.aborted) return 0;
    for (const plugin of localMcpPlugins) {
      kernel.engine.register(plugin);
    }

    const startRes = await kernel.start();
    if (controller.signal.aborted) return 0;
    if (startRes.failed.length > 0) {
      writeErr(`Some MCP plugins failed to start: ${JSON.stringify(startRes.failed)}\n`);
    }

    const bridge = kernel.engine.getService("mcpBridge") as McpBridgeRuntimeService | undefined;
    if (!bridge) {
      writeErr("mcp-bridge plugin service is unavailable\n");
      return 1;
    }

    const resolveScope = (): McpCallScope => {
      const projectPolicy =
        orgId && projectId ? bridge.store.getProjectPolicy(orgId, projectId) : null;
      const agentPolicy = agentId ? (kernel?.chat.getAgent(agentId)?.mcpConfig ?? null) : null;
      return {
        orgId,
        projectId,
        agentId,
        userRole: role,
        workspaceId,
        workspacePath,
        projectPolicy,
        agentPolicy,
        timeoutMs,
      };
    };

    const inputStream = io.input ?? stdinToReadableStream();
    await serveMcpStdio(bridge.protocol, inputStream, (line) => writeOut(line), {
      resolveScope,
      signal: controller.signal,
    });

    return 0;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    io.signal?.removeEventListener("abort", onExternalAbort);
    try {
      if (kernel) await kernel.shutdown();
    } finally {
      console.log = origConsole.log;
      console.info = origConsole.info;
      console.warn = origConsole.warn;
      console.debug = origConsole.debug;
    }
  }
}
