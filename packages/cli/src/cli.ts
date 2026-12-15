import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type AgentXKernel, createKernel } from "@agentx/kernel";
import { BridgeProcessTracker } from "@agentx/plugin-sdk";
import { getBuiltinPlugins, loadLocalDirectoryPluginEntries } from "./builtins.ts";
import { loadSystemOpsBootConfig } from "./cli-settings.ts";
import { runMcpCommand } from "./mcp-cmd.ts";
import { runMigrateV1Command } from "./migrate-v1-cmd.ts";
import { runPluginCommand } from "./plugin-cmd.ts";
import { createStaticWebHandler, resolveWebBuildFingerprint } from "./web-assets.ts";

export const AGENTX_VERSION = "2.0.0";
export const RESTART_EXIT_CODE = 75;

export interface AssembleOptions {
  dbPath: string;
  dataDir?: string;
  setupToken?: string;
  pluginsDir?: string;
  startupSignal?: AbortSignal;
  processTracker?: BridgeProcessTracker;
  runtimeCommands?: Record<string, string>;
  maxConcurrentRuns?: number;
  onRestartRequested?: () => Promise<boolean> | boolean;
}

export function resolveAgentXBuildVersion(): string {
  const fingerprint = resolveWebBuildFingerprint();
  return fingerprint ? `${AGENTX_VERSION}-${fingerprint}` : AGENTX_VERSION;
}

export async function assembleAgentX(options: AssembleOptions): Promise<AgentXKernel> {
  if (options.dbPath !== ":memory:") {
    mkdirSync(dirname(options.dbPath), { recursive: true });
  }
  const savedBoot = loadSystemOpsBootConfig(options.dbPath);
  const kernel = createKernel({
    dbPath: options.dbPath,
    dataDir: options.dataDir,
    buildVersion: resolveAgentXBuildVersion(),
    setupToken: options.setupToken,
    runtimeCommands: options.runtimeCommands ?? savedBoot.runtimeCommands,
    maxConcurrentRuns: options.maxConcurrentRuns ?? savedBoot.maxConcurrentRuns,
    onRestartRequested: options.onRestartRequested,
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
      `AgentX v${AGENTX_VERSION}\n\nUsage:\n  agentx start [--port 3000] [--host 127.0.0.1] [--db <path>] [--plugins-dir <dir>]\n  agentx plugin <list|install|remove|enable|disable> [args...]\n  agentx mcp [--db <path>] [--data-dir <dir>] [--org <orgId>] [--project <projectId>] [--agent <agentId>] [--workspace <workspaceId>]\n  agentx migrate-v1 <v1.db> --to <v2.db> [--dry-run] [--core-only] [--attachments-dir <dir>]\n  agentx --version\n`,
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
    return runMigrateV1Command(argv.slice(1), writeOut, writeErr);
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
  let hasExplicitPort = Boolean(process.env.AGENTX_PORT);
  let hasExplicitHost = Boolean(process.env.AGENTX_HOST);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--port" && args[i + 1]) {
      port = Number(args[++i]);
      hasExplicitPort = true;
    } else if (a === "--host" && args[i + 1]) {
      host = args[++i] ?? host;
      hasExplicitHost = true;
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

  const savedBoot = loadSystemOpsBootConfig(dbPath, { clearRestartFlag: true });
  const listenHost = hasExplicitHost ? host : (savedBoot.listenIp ?? host);
  const listenPort = hasExplicitPort
    ? port
    : savedBoot.tls
      ? (savedBoot.tlsListenPort ?? port)
      : (savedBoot.listenPort ?? port);

  const controller = new AbortController();
  let resolveWait: (() => void) | null = null;
  let restartRequested = false;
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
      runtimeCommands: savedBoot.runtimeCommands,
      maxConcurrentRuns: savedBoot.maxConcurrentRuns,
      onRestartRequested: () => {
        restartRequested = true;
        setTimeout(() => triggerStop(), 50);
        return true;
      },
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

    const server = kernel.listen(listenPort, listenHost, savedBoot.tls);
    const scheme = savedBoot.tls ? "https" : "http";
    writeOut(
      `AgentX v${AGENTX_VERSION} listening on ${scheme}://${server.hostname}:${server.port}\n`,
    );

    if (!controller.signal.aborted) {
      await new Promise<void>((resolve) => {
        resolveWait = resolve;
        if (controller.signal.aborted) resolve();
      });
    }
    return restartRequested ? RESTART_EXIT_CODE : 0;
  } catch (err) {
    if (controller.signal.aborted) return restartRequested ? RESTART_EXIT_CODE : 0;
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
