import { Database } from "bun:sqlite";
import { existsSync, linkSync, mkdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { openKernelDatabase } from "./db/database.ts";
import { type MigrateV1Report, migrateV1Core, validateV1SourceSchema } from "./migrate-v1.ts";

export interface MigrateV1FileOptions {
  v1Path: string;
  toPath?: string;
  dryRun?: boolean;
  /** Internal test hook invoked immediately before atomic publish to verify concurrent target creation. */
  onBeforePublish?: () => void;
}

function pointsToSameFile(aPath: string, bPath: string): boolean {
  if (resolve(aPath) === resolve(bPath)) return true;
  if (!existsSync(aPath) || !existsSync(bPath)) return false;
  try {
    if (realpathSync(aPath) === realpathSync(bPath)) return true;
  } catch {
    // ignore realpath error
  }
  try {
    const sa = statSync(aPath);
    const sb = statSync(bPath);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // ignore cleanup failure
  }
}

function isEexistError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "EEXIST"
  );
}

/**
 * Safe file-level v1 -> v2 migrator:
 * 1. Verifies source exists and matches v1 schema (read-only) BEFORE touching target.
 * 2. Refuses source conflicts with target or any SQLite auxiliary file (-wal/-shm/-journal),
 *    including symlinks and hardlinks.
 * 3. Refuses writing to an existing target database or target with pre-existing auxiliary files.
 * 4. Writes into an isolated temporary file in the target directory and publishes with atomic
 *    exclusive `linkSync` (fails with EEXIST if another process created `toPath` concurrently).
 * 5. In `dryRun` mode, executes full constraint-checked writes into `:memory:` and discards.
 */
export function migrateV1DatabaseFile(options: MigrateV1FileOptions): MigrateV1Report {
  const { v1Path, toPath, dryRun = false, onBeforePublish } = options;

  if (!existsSync(v1Path)) {
    throw new Error(`Source v1 database does not exist: ${v1Path}`);
  }
  const srcStat = statSync(v1Path);
  if (!srcStat.isFile()) {
    throw new Error(`Source v1 path is not a regular file: ${v1Path}`);
  }

  // Validate v1 source schema read-only BEFORE opening or creating any target file.
  const probe = new Database(v1Path, { readonly: true });
  try {
    validateV1SourceSchema(probe);
  } finally {
    probe.close();
  }

  if (dryRun) {
    const memTarget = openKernelDatabase(":memory:");
    try {
      return migrateV1Core(v1Path, memTarget, { dryRun: true });
    } finally {
      memTarget.close();
    }
  }

  if (!toPath?.trim()) {
    throw new Error("Target database path (--to) is required when not using --dry-run");
  }

  const targetPaths = [toPath, `${toPath}-wal`, `${toPath}-shm`, `${toPath}-journal`];
  for (const candidate of targetPaths) {
    if (pointsToSameFile(v1Path, candidate)) {
      throw new Error(
        `Refusing to migrate: source "${v1Path}" points to the same file as target or SQLite auxiliary path "${candidate}"`,
      );
    }
  }
  for (const candidate of targetPaths) {
    if (existsSync(candidate)) {
      throw new Error(
        `Target database or SQLite auxiliary file "${candidate}" already exists; choose a fresh output path`,
      );
    }
  }

  const resolvedTarget = resolve(toPath);
  const targetDir = dirname(resolvedTarget);
  mkdirSync(targetDir, { recursive: true });
  const tempPath = `${resolvedTarget}.migrating-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;

  const tempDb = openKernelDatabase(tempPath);
  try {
    const report = migrateV1Core(v1Path, tempDb, { dryRun: false });
    tempDb.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    tempDb.close();

    safeUnlink(`${tempPath}-wal`);
    safeUnlink(`${tempPath}-shm`);
    onBeforePublish?.();

    // Atomic exclusive publish: linkSync fails with EEXIST if target was created concurrently!
    try {
      linkSync(tempPath, resolvedTarget);
    } catch (err) {
      if (isEexistError(err)) {
        throw new Error(
          `Target database "${toPath}" already exists (created concurrently during migration)`,
        );
      }
      throw err;
    }
    safeUnlink(tempPath);
    return report;
  } catch (err) {
    try {
      tempDb.close();
    } catch {
      // ignore
    }
    safeUnlink(tempPath);
    safeUnlink(`${tempPath}-wal`);
    safeUnlink(`${tempPath}-shm`);
    throw err;
  }
}
