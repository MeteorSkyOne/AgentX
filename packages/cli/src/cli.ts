import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type AgentXKernel, createKernel, migrateV1DatabaseFile } from "@agentx/kernel";
import { BridgeProcessTracker } from "@agentx/plugin-sdk";
import { getBuiltinPlugins, loadLocalDirectoryPluginEntries } from "./builtins.ts";
import { runMcpCommand } from "./mcp-cmd.ts";
import { runPluginCommand } from "./plugin-cmd.ts";
import { createStaticWebHandler } from "./web-assets.ts";

export const AGENTX_VERSION = "2.0.0";

export interface AssembleOptions {
  dbPath: string;
  dataDir?: string;
  setupToken?: string;
  pluginsDir?: string;
  startupSignal?: AbortSignal;
  processTracker?: BridgeProcessTracker;
}

export async function assembleAgentX(options: AssembleOptions): Promise<AgentXKernel> {
  if (options.dbPath !== ":memory:") {
    mkdirSync(dirname(options.dbPath), { recursive: true });
  }
  const kernel = createKernel({
    dbPath: options.dbPath,
    setupToken: options.setupToken,
    staticHandler: createStaticWebHandler(),
  });

  for (const plugin of getBuiltinPlugins({
    dbPath: options.dbPath,
    dataDir: options.dataDir,
    startupSignal: options.startupSignal,
  })) {
    kernel.pluginManager.registerPlugin(plugin, { source: "builtin" });
  }
  if (options.pluginsDir) {
    const disabledIds = kernel.pluginManager.getDisabledPluginIds();
    const persistedProvides = kernel.pluginManager.getPersistedProvidesMap();
    const locals = await loadLocalDirectoryPluginEntries(options.pluginsDir, {
      startupSignal: options.startupSignal,
      processTracker: options.processTracker,
      disabledIds,
      persistedProvides,
    });
    for (const item of locals) {
      kernel.pluginManager.registerPlugin(item.definition, {
        source: item.source,
        origin: item.origin,
        pluginDir: item.pluginDir,
        webEntryPath: item.webEntryPath,
        resolveDefinition: item.resolveDefinition,
        isPlaceholderManifest: item.isPlaceholderManifest,
      });
    }
  }
  return kernel;
}

export interface CliIO {
  input?: ReadableStream<Uint8Array>;
  signal?: AbortSignal;
  writeOut?: (text: string) => void;
  writeErr?: (text: string) => void;
}

export async function runCli(argv: string[], io: CliIO = {}): Promise<number> {
  const writeOut = io.writeOut ?? ((s) => process.stdout.write(s));
  const writeErr = io.writeErr ?? ((s) => process.stderr.write(s));
  const cmd = argv[0];

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    writeOut(
      `AgentX v${AGENTX_VERSION}\n\nUsage:\n  agentx start [--port 3000] [--host 127.0.0.1] [--db <path>] [--plugins-dir <dir>]\n  agentx plugin <list|install|remove|enable|disable> [args...]\n  agentx mcp [--db <path>] [--data-dir <dir>] [--org <orgId>] [--project <projectId>] [--agent <agentId>] [--workspace <workspaceId>]\n  agentx migrate-v1 <v1.db> --to <v2.db> [--dry-run]\n  agentx --version\n`,
    );
    return 0;
  }

  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    writeOut(`agentx ${AGENTX_VERSION}\n`);
    return 0;
  }

  if (cmd === "plugin") {
    return runPluginCommand(argv.slice(1), io);
  }

  if (cmd === "migrate-v1") {
    return runMigrateV1(argv.slice(1), writeOut, writeErr);
  }

  if (cmd === "mcp") {
    return runMcpCommand(argv.slice(1), io);
  }

  if (cmd === "start") {
    return runStart(argv.slice(1), writeOut, writeErr, io.signal);
  }

  writeErr(`Unknown command: ${cmd}\n`);
  return 2;
}

function runMigrateV1(
  args: string[],
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): number {
  const v1Path = args[0];
  let toPath = "";
  let dryRun = false;

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--to" && args[i + 1]) {
      toPath = args[i + 1] ?? "";
      i++;
    }
  }

  if (!v1Path || (!dryRun && !toPath)) {
    writeErr("Usage: agentx migrate-v1 <v1.db> --to <v2.db> [--dry-run]\n");
    return 2;
  }

  try {
    const report = migrateV1DatabaseFile({ v1Path, toPath: toPath || undefined, dryRun });
    writeOut(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (err) {
    writeErr(`migrate-v1 failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function runStart(
  args: string[],
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  externalSignal?: AbortSignal,
): Promise<number> {
  let dataDir = process.env.AGENTX_DATA_DIR ?? join(homedir(), ".agentx-v2");
  let port = Number(process.env.AGENTX_PORT ?? 3000);
  let host = process.env.AGENTX_HOST ?? "127.0.0.1";
  let dbPath = process.env.AGENTX_DB_PATH ?? "";
  let pluginsDir = "";

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--port" && args[i + 1]) {
      port = Number(args[++i]);
    } else if (a === "--host" && args[i + 1]) {
      host = args[++i] ?? host;
    } else if (a === "--data-dir" && args[i + 1]) {
      dataDir = args[++i] ?? dataDir;
    } else if (a === "--db" && args[i + 1]) {
      dbPath = args[++i] ?? dbPath;
    } else if (a === "--plugins-dir" && args[i + 1]) {
      pluginsDir = args[++i] ?? pluginsDir;
    }
  }

  if (!dbPath) dbPath = join(dataDir, "agentx.db");
  if (!pluginsDir) pluginsDir = join(dataDir, "plugins");

  const controller = new AbortController();
  let resolveWait: (() => void) | null = null;
  const triggerStop = () => {
    controller.abort();
    resolveWait?.();
  };
  const onExternalAbort = () => triggerStop();
  const onSigInt = () => triggerStop();
  const onSigTerm = () => triggerStop();

  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  // Register idempotent signal handlers BEFORE assembling/starting out-of-process plugins
  // and keep them attached until kernel.shutdown() finishes reaping detached process groups.
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  let kernel: AgentXKernel | null = null;
  const processTracker = new BridgeProcessTracker();
  try {
    if (controller.signal.aborted) return 0;
    kernel = await assembleAgentX({
      dbPath,
      dataDir,
      pluginsDir,
      startupSignal: controller.signal,
      processTracker,
    });
    if (controller.signal.aborted) return 0;

    const startRes = await kernel.start();
    if (controller.signal.aborted) return 0;
    if (startRes.failed.length > 0) {
      writeErr(`Some plugins failed to start: ${JSON.stringify(startRes.failed)}\n`);
    }

    if (kernel.auth.getStatus().needsSetup) {
      writeOut(`Initial admin setup token: ${kernel.auth.setupToken}\n`);
    }

    const server = kernel.listen(port, host);
    writeOut(`AgentX v${AGENTX_VERSION} listening on http://${server.hostname}:${server.port}\n`);

    if (!controller.signal.aborted) {
      await new Promise<void>((resolve) => {
        resolveWait = resolve;
        if (controller.signal.aborted) resolve();
      });
    }
    return 0;
  } catch (err) {
    if (controller.signal.aborted) return 0;
    writeErr(`AgentX start failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    try {
      if (kernel) await kernel.shutdown();
    } finally {
      await processTracker.reapRemaining();
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
