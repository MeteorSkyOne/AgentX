import { homedir } from "node:os";
import { join } from "node:path";
import { getBuiltinPluginIds, getBuiltinPlugins } from "./builtins.ts";
import type { CliIO } from "./cli.ts";
import {
  installPlugin,
  listInstalledPlugins,
  removePlugin,
  setPluginEnabledOffline,
} from "./plugin-installer.ts";

interface ParsedPluginFlags {
  positional: string[];
  dataDir: string;
  dbPath: string;
  pluginsDir: string;
  force: boolean;
  json: boolean;
  registry?: string;
}

function parseFlags(args: string[]): ParsedPluginFlags {
  let dataDir = process.env.AGENTX_DATA_DIR ?? join(homedir(), ".agentx-v2");
  let dbPath = process.env.AGENTX_DB_PATH ?? "";
  let pluginsDir = "";
  let force = false;
  let json = false;
  let registry: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--data-dir" && args[i + 1]) {
      dataDir = args[++i] ?? dataDir;
    } else if (a === "--db" && args[i + 1]) {
      dbPath = args[++i] ?? dbPath;
    } else if (a === "--plugins-dir" && args[i + 1]) {
      pluginsDir = args[++i] ?? pluginsDir;
    } else if (a === "--registry" && args[i + 1]) {
      registry = args[++i];
    } else if (a === "--force") {
      force = true;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    } else {
      positional.push(a);
    }
  }

  if (!dbPath) dbPath = join(dataDir, "agentx.db");
  if (!pluginsDir) pluginsDir = join(dataDir, "plugins");

  return { positional, dataDir, dbPath, pluginsDir, force, json, registry };
}

const USAGE = `Usage:
  agentx plugin list [--data-dir <dir>] [--db <path>] [--plugins-dir <dir>] [--json]
  agentx plugin install <local-path | git-url | npm-pkg> [--data-dir <dir>] [--db <path>] [--plugins-dir <dir>] [--force] [--registry <url>] [--json]
  agentx plugin remove <pluginId> [--data-dir <dir>] [--db <path>] [--plugins-dir <dir>] [--json]
  agentx plugin enable <pluginId> [--data-dir <dir>] [--db <path>] [--json]
  agentx plugin disable <pluginId> [--data-dir <dir>] [--db <path>] [--json]
`;

export async function runPluginCommand(args: string[], io: CliIO = {}): Promise<number> {
  const writeOut = io.writeOut ?? ((s) => process.stdout.write(s));
  const writeErr = io.writeErr ?? ((s) => process.stderr.write(s));
  const sub = args[0];

  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    writeOut(USAGE);
    return 0;
  }

  const flags = parseFlags(args.slice(1));
  const builtinIds = getBuiltinPluginIds();

  try {
    if (sub === "list") {
      const builtinManifests = getBuiltinPlugins().map((p) => p.manifest);
      const list = listInstalledPlugins({
        pluginsDir: flags.pluginsDir,
        dbPath: flags.dbPath,
        builtinManifests,
      });
      if (flags.json) {
        writeOut(`${JSON.stringify(list, null, 2)}\n`);
      } else {
        for (const p of list) {
          const status = p.enabled ? "enabled" : "disabled";
          writeOut(`${p.id}\t${p.version}\t${p.source}\t${p.mode}\t${status}\n`);
        }
      }
      return 0;
    }

    if (sub === "install") {
      const source = flags.positional[0];
      if (!source) {
        writeErr("Usage: agentx plugin install <local-path | git-url | npm-pkg> [--force]\n");
        return 2;
      }
      const record = await installPlugin(source, {
        pluginsDir: flags.pluginsDir,
        dbPath: flags.dbPath,
        force: flags.force,
        builtinIds,
        npmRegistry: flags.registry,
      });
      if (flags.json) {
        writeOut(`${JSON.stringify(record, null, 2)}\n`);
      } else {
        writeOut(`Installed plugin "${record.id}" v${record.version} (${record.source})\n`);
      }
      return 0;
    }

    if (sub === "remove" || sub === "uninstall") {
      const pluginId = flags.positional[0];
      if (!pluginId) {
        writeErr("Usage: agentx plugin remove <pluginId>\n");
        return 2;
      }
      const res = removePlugin(pluginId, {
        pluginsDir: flags.pluginsDir,
        dbPath: flags.dbPath,
        builtinIds,
      });
      if (flags.json) {
        writeOut(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        writeOut(`Removed plugin "${res.id}"\n`);
      }
      return 0;
    }

    if (sub === "enable" || sub === "disable") {
      const pluginId = flags.positional[0];
      if (!pluginId) {
        writeErr(`Usage: agentx plugin ${sub} <pluginId>\n`);
        return 2;
      }
      const enabled = sub === "enable";
      setPluginEnabledOffline(pluginId, enabled, flags.dbPath);
      if (flags.json) {
        writeOut(`${JSON.stringify({ id: pluginId, enabled }, null, 2)}\n`);
      } else {
        writeOut(`${enabled ? "Enabled" : "Disabled"} plugin "${pluginId}"\n`);
      }
      return 0;
    }

    writeErr(`Unknown plugin subcommand: ${sub}\n${USAGE}`);
    return 2;
  } catch (err) {
    writeErr(`plugin ${sub} failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
