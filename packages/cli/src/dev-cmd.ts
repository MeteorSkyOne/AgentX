import { existsSync, type FSWatcher, watch } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { CliIO } from "./cli.ts";

export type DevStartRunner = (
  args: string[],
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  signal?: AbortSignal,
) => Promise<number>;

const DEV_USAGE = `Usage:
  agentx dev [--port 3000] [--host 127.0.0.1] [--db <path>] [--data-dir <dir>] [--plugins-dir <dir>] [--watch-dir <dir>] [--no-watch]
`;

const WATCHED_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".json", ".css"]);

function isRelevantChange(filename: string | null): boolean {
  if (!filename) return true;
  if (
    filename.includes("node_modules") ||
    filename.includes(".git") ||
    filename.endsWith(".db") ||
    filename.endsWith(".db-wal") ||
    filename.endsWith(".db-shm")
  ) {
    return false;
  }
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return false;
  return WATCHED_EXTENSIONS.has(filename.slice(dot));
}

function resolveDefaultWatchDirs(pluginsDir: string): string[] {
  const dirs: string[] = [];
  if (existsSync(pluginsDir)) {
    dirs.push(pluginsDir);
  }
  const workspacePackages = resolve("packages");
  const workspacePlugins = resolve("plugins");
  if (existsSync(workspacePackages)) dirs.push(workspacePackages);
  if (existsSync(workspacePlugins)) dirs.push(workspacePlugins);
  return dirs;
}

export async function runDevCommand(
  args: string[],
  io: CliIO = {},
  startRunner?: DevStartRunner,
): Promise<number> {
  const writeOut = io.writeOut ?? ((s: string) => process.stdout.write(s));
  const writeErr = io.writeErr ?? ((s: string) => process.stderr.write(s));

  if (args.includes("--help") || args.includes("-h")) {
    writeOut(DEV_USAGE);
    return 0;
  }

  if (!startRunner) {
    writeErr("Dev start runner is unavailable\n");
    return 1;
  }

  let dataDir = process.env.AGENTX_DATA_DIR ?? join(homedir(), ".agentx-v2");
  let pluginsDir = "";
  let noWatch = false;
  const explicitWatchDirs: string[] = [];
  const startArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--no-watch") {
      noWatch = true;
    } else if (a === "--watch-dir" && args[i + 1] !== undefined) {
      explicitWatchDirs.push(resolve(args[++i] ?? "."));
    } else if (a === "--data-dir" && args[i + 1] !== undefined) {
      const val = args[++i] ?? dataDir;
      dataDir = val;
      startArgs.push("--data-dir", val);
    } else if (a === "--plugins-dir" && args[i + 1] !== undefined) {
      const val = args[++i] ?? pluginsDir;
      pluginsDir = val;
      startArgs.push("--plugins-dir", val);
    } else {
      startArgs.push(a);
    }
  }

  if (!pluginsDir) pluginsDir = join(dataDir, "plugins");
  const watchDirs = noWatch
    ? []
    : explicitWatchDirs.length > 0
      ? explicitWatchDirs
      : resolveDefaultWatchDirs(pluginsDir);

  const outerController = new AbortController();
  const onExternalAbort = () => outerController.abort();
  const onSigInt = () => outerController.abort();
  const onSigTerm = () => outerController.abort();

  if (io.signal) {
    if (io.signal.aborted) outerController.abort();
    else io.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  let currentRunController: AbortController | null = null;
  let reloadRequested = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const watchers: FSWatcher[] = [];

  const scheduleReload = (changedPath: string) => {
    if (outerController.signal.aborted) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (outerController.signal.aborted) return;
      reloadRequested = true;
      writeOut(`AgentX dev detected change (${changedPath}), restarting...\n`);
      currentRunController?.abort();
    }, 150);
  };

  for (const dir of watchDirs) {
    if (!existsSync(dir)) continue;
    try {
      const watcher = watch(dir, { recursive: true }, (_eventType, filename) => {
        const name = typeof filename === "string" ? filename : null;
        if (!isRelevantChange(name)) return;
        scheduleReload(name ?? dir);
      });
      watchers.push(watcher);
    } catch {
      // Ignore platforms/directories that reject recursive fs.watch
    }
  }

  writeOut(
    `AgentX dev server starting (watching ${watchers.length} director${watchers.length === 1 ? "y" : "ies"})...\n`,
  );

  try {
    while (!outerController.signal.aborted) {
      reloadRequested = false;
      const runController = new AbortController();
      currentRunController = runController;
      const onOuterAbort = () => runController.abort();
      outerController.signal.addEventListener("abort", onOuterAbort, { once: true });

      let exitCode: number;
      try {
        exitCode = await startRunner(startArgs, writeOut, writeErr, runController.signal);
      } finally {
        outerController.signal.removeEventListener("abort", onOuterAbort);
        currentRunController = null;
      }

      if (outerController.signal.aborted) {
        return 0;
      }
      // Watch edits can reuse this runtime. A requested restart must load the new executable.
      if (reloadRequested && exitCode === 0) {
        continue;
      }
      return exitCode;
    }
    return 0;
  } finally {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    io.signal?.removeEventListener("abort", onExternalAbort);
  }
}
