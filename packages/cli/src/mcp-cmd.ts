import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createKernel } from "@agentx/kernel";
import {
  type McpBridgeRuntimeService,
  type McpCallScope,
  serveMcpStdio,
} from "@agentx/plugin-mcp-bridge";
import { BridgeProcessTracker } from "@agentx/plugin-sdk";
import { getMcpCliBuiltinPlugins, loadMcpToolLocalPluginEntries } from "./mcp-plugins.ts";
import { acquireIsolatedProtocolStdout, installConsoleStderrGuard } from "./mcp-stdio-guard.ts";

type OrgRole = "owner" | "admin" | "member";

export interface McpCommandIO {
  input?: ReadableStream<Uint8Array>;
  writeOut?: (
    text: string,
    signal?: AbortSignal,
    onProgress?: (bytesWritten: number) => void,
  ) => void | Promise<void>;
  writeErr?: (text: string) => void;
  signal?: AbortSignal;
  /**
   * When true (standalone CLI entrypoint), keep fd 1 -> stderr and console -> stderr redirection
   * active after `runMcpCommand()` returns so `beforeExit` / `exit` hooks cannot pollute stdout.
   */
  keepStdoutIsolated?: boolean;
}

const VALID_ROLES = new Set<OrgRole>(["owner", "admin", "member"]);

function isDbPathWritable(dbPath: string): boolean {
  try {
    accessSync(dbPath, constants.W_OK);
    accessSync(dirname(dbPath), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function runMcpCommand(args: string[], io: McpCommandIO = {}): Promise<number> {
  const controller = new AbortController();
  const writeErr = io.writeErr ?? ((s: string) => process.stderr.write(s));
  const isolatedStdout = io.writeOut
    ? null
    : acquireIsolatedProtocolStdout({ onBrokenPipe: () => controller.abort() });
  const writeOut: (
    text: string,
    signal?: AbortSignal,
    onProgress?: (bytesWritten: number) => void,
  ) => void | Promise<void> =
    io.writeOut ??
    isolatedStdout?.writeOut ??
    ((s: string) => {
      process.stdout.write(s);
    });
  const restoreConsole = installConsoleStderrGuard(writeErr);

  let dataDir = process.env.AGENTX_DATA_DIR ?? join(homedir(), ".agentx-v2");
  let dbPath = process.env.AGENTX_DB_PATH ?? "";
  let pluginsDir = "";
  let orgId = process.env.AGENTX_ORG_ID?.trim() || undefined;
  let projectId = process.env.AGENTX_PROJECT_ID?.trim() || undefined;
  let agentId = process.env.AGENTX_AGENT_ID?.trim() || undefined;
  let workspaceId = process.env.AGENTX_WORKSPACE_ID?.trim() || undefined;
  let role: OrgRole = "member";
  let timeoutMs: number | undefined;

  try {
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

    const onExternalAbort = () => controller.abort();
    const onSigInt = () => controller.abort();
    const onSigTerm = () => controller.abort();

    if (io.signal) {
      if (io.signal.aborted) controller.abort();
      else io.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    // Keep signal listeners active (and idempotent on repeated signals) through kernel.shutdown()
    // so EOF -> SIGTERM / SIGINT never terminates before downstream process groups are reaped.
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    let kernel: ReturnType<typeof createKernel> | null = null;
    const processTracker = new BridgeProcessTracker();

    try {
      if (controller.signal.aborted) return 0;
      const hasOnDiskDb = dbPath !== ":memory:" && existsSync(dbPath);
      const effectiveDbPath = dbPath === ":memory:" || !hasOnDiskDb ? ":memory:" : dbPath;
      const readonlyDb = effectiveDbPath !== ":memory:" && !isDbPathWritable(effectiveDbPath);
      kernel = createKernel({
        dbPath: effectiveDbPath,
        logger: stderrLogger,
        readonly: readonlyDb,
      });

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

      for (const plugin of getMcpCliBuiltinPlugins({
        dbPath: effectiveDbPath,
        dataDir,
        scopeFilter: { orgId, projectId },
        startupSignal: controller.signal,
      })) {
        kernel.pluginManager.registerPlugin(plugin, { source: "builtin" });
      }
      const disabledIds = kernel.pluginManager.getDisabledPluginIds();
      const localMcpPlugins = await loadMcpToolLocalPluginEntries(pluginsDir, {
        startupSignal: controller.signal,
        processTracker,
        disabledIds,
      });
      if (controller.signal.aborted) return 0;
      for (const item of localMcpPlugins) {
        kernel.pluginManager.registerPlugin(item.definition, {
          source: item.source,
          origin: item.origin,
          pluginDir: item.pluginDir,
          webEntryPath: item.webEntryPath,
        });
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

      // Use native Bun.stdin.stream() so pre-buffered piped stdin + immediate EOF never misses "end".
      const inputStream = io.input ?? Bun.stdin.stream();
      const stdioRes = await serveMcpStdio(
        bridge.protocol,
        inputStream,
        (line, writeSignal, onProgress) => writeOut(line, writeSignal, onProgress),
        {
          resolveScope,
          signal: controller.signal,
        },
      );
      if (!stdioRes.complete && !controller.signal.aborted) {
        writeErr(
          `[agentx-mcp:error] MCP stdio transport ended with incomplete output${
            stdioRes.truncatedFrame ? " (truncated JSON-RPC frame)" : ""
          }: ${stdioRes.reason ?? "unknown"}\n`,
        );
        return 1;
      }

      return 0;
    } finally {
      try {
        if (kernel) await kernel.shutdown();
      } finally {
        await processTracker.reapRemaining();
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        io.signal?.removeEventListener("abort", onExternalAbort);
      }
    }
  } finally {
    if (io.keepStdoutIsolated) {
      isolatedStdout?.close();
    } else {
      restoreConsole();
      isolatedStdout?.restore();
    }
  }
}
