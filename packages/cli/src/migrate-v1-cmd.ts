import { migrateV1DatabaseFile } from "@agentx/kernel";
import { metricsV1Migrator } from "@agentx/plugin-metrics";
import { notificationsV1Migrator } from "@agentx/plugin-notifications";
import { roadmapV1Migrator } from "@agentx/plugin-roadmap";
import { scheduledTasksV1Migrator } from "@agentx/plugin-scheduled-tasks";
import type { V1PluginMigrator } from "@agentx/plugin-sdk";

const MIGRATE_V1_USAGE = `Usage:
  agentx migrate-v1 <v1.db> --to <v2.db> [options]

Options:
  --to <v2.db>                  Target v2 SQLite database path (required unless --dry-run)
  --dry-run                     Validate and simulate full import in memory without writing files
  --core-only                   Migrate only core tables (skip official business plugin tables)
  --attachments-dir <dir>       Source v1 attachments directory to validate and copy
  --to-attachments-dir <dir>    Target attachments directory (default: <dirname(--to)>/attachments; runtime/MCP reads <data-dir>/attachments)
  -h, --help                    Show this help message
`;

export function getBuiltinV1PluginMigrators(): readonly V1PluginMigrator[] {
  return [roadmapV1Migrator, scheduledTasksV1Migrator, metricsV1Migrator, notificationsV1Migrator];
}

interface ParsedMigrateV1Args {
  help: boolean;
  v1Path: string;
  toPath: string;
  dryRun: boolean;
  coreOnly: boolean;
  attachmentsDir: string;
  toAttachmentsDir: string;
}

function takeFlagValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; next: number } {
  const cur = args[index] ?? "";
  const eq = cur.indexOf("=");
  if (eq !== -1) {
    const val = cur.slice(eq + 1);
    if (!val) throw new Error(`Missing value for ${flag}`);
    return { value: val, next: index };
  }
  const val = args[index + 1];
  if (!val || val.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: val, next: index + 1 };
}

function parseMigrateV1Args(args: string[]): ParsedMigrateV1Args {
  const out: ParsedMigrateV1Args = {
    help: false,
    v1Path: "",
    toPath: "",
    dryRun: false,
    coreOnly: false,
    attachmentsDir: "",
    toAttachmentsDir: "",
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--help" || a === "-h") {
      out.help = true;
      return out;
    }
    if (a === "--dry-run") {
      out.dryRun = true;
      continue;
    }
    if (a === "--core-only") {
      out.coreOnly = true;
      continue;
    }
    if (a === "--to" || a.startsWith("--to=")) {
      const taken = takeFlagValue(args, i, "--to");
      out.toPath = taken.value;
      i = taken.next;
      continue;
    }
    if (a === "--attachments-dir" || a.startsWith("--attachments-dir=")) {
      const taken = takeFlagValue(args, i, "--attachments-dir");
      out.attachmentsDir = taken.value;
      i = taken.next;
      continue;
    }
    if (a === "--to-attachments-dir" || a.startsWith("--to-attachments-dir=")) {
      const taken = takeFlagValue(args, i, "--to-attachments-dir");
      out.toAttachmentsDir = taken.value;
      i = taken.next;
      continue;
    }
    if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    }
    if (out.v1Path) {
      throw new Error(`Unexpected extra positional argument: ${a}`);
    }
    out.v1Path = a;
  }

  return out;
}

export function runMigrateV1Command(
  args: string[],
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
): number {
  let parsed: ParsedMigrateV1Args;
  try {
    parsed = parseMigrateV1Args(args);
  } catch (err) {
    writeErr(`${err instanceof Error ? err.message : String(err)}\n${MIGRATE_V1_USAGE}`);
    return 2;
  }

  if (parsed.help) {
    writeOut(MIGRATE_V1_USAGE);
    return 0;
  }

  if (!parsed.v1Path || (!parsed.dryRun && !parsed.toPath)) {
    writeErr(MIGRATE_V1_USAGE);
    return 2;
  }

  try {
    const report = migrateV1DatabaseFile({
      v1Path: parsed.v1Path,
      toPath: parsed.toPath || undefined,
      dryRun: parsed.dryRun,
      coreOnly: parsed.coreOnly,
      pluginMigrators: parsed.coreOnly ? [] : getBuiltinV1PluginMigrators(),
      attachmentsDir: parsed.attachmentsDir || undefined,
      toAttachmentsDir: parsed.toAttachmentsDir || undefined,
    });
    writeOut(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (err) {
    writeErr(`migrate-v1 failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
