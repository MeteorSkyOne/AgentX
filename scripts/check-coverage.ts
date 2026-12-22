import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

export interface CoverageRow {
  file: string;
  funcs: number;
  lines: number;
  uncovered: string;
}

interface CliOptions {
  targets: string[];
  enforcedPrefixes: string[];
  minLines: number;
  minFuncs: number;
}

const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx)$/;
const COVERAGE_TIMEOUT_MS = 60_000;
let nextTaskId = 0;

const DEFAULT_ENFORCED_PREFIXES = [
  "ui/",
  "stores/webEventHub.ts",
  "stores/layoutStore.ts",
  "stores/preferencesStore.ts",
  "stores/slotStore.ts",
  "stores/slotTypes.ts",
  "components/AgentAvatar.tsx",
  "components/AuthGate.tsx",
  "components/PluginConfigFields.tsx",
  "components/PluginConfigForm.tsx",
].map((p) => `packages/web-core/src/${p}`);

const normalizeTarget = (raw: string): string => raw.replaceAll("\\", "/").replace(/\/+$/, "");

function collectTestFiles(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  if (statSync(dir).isFile()) return TEST_FILE_RE.test(dir) ? [normalizeTarget(dir)] : [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "dist-web" || entry === ".git") {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) results.push(...collectTestFiles(full));
    else if (TEST_FILE_RE.test(entry)) {
      results.push(relative(process.cwd(), full).replaceAll("\\", "/"));
    }
  }
  return results.sort();
}

function discoverScopedTargets(): string[] {
  const targets: string[] = [];
  for (const parent of ["packages", "plugins"]) {
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent).sort()) {
      const full = join(parent, entry);
      if (statSync(full).isDirectory() && collectTestFiles(full).length > 0) targets.push(full);
    }
  }
  return targets;
}

function failArg(message: string): never {
  console.error(`Argument error: ${message}`);
  process.exit(1);
}

function parseNumberOption(flag: string, raw: string | undefined): number {
  const parsed = Number(raw);
  if (!raw || !Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    failArg(`Invalid percentage for ${flag}: ${raw ?? ""}`);
  }
  return parsed;
}

function parseFlag(flag: string, argv: string[], i: number): [string, number] {
  const arg = argv[i] ?? "";
  if (arg === flag) {
    const val = argv[i + 1];
    if (!val) failArg(`Missing value for ${flag}`);
    return [val, i + 1];
  }
  const val = arg.slice(flag.length + 1);
  if (!val) failArg(`Missing value for ${flag}=`);
  return [val, i];
}

export function parseArgs(argv: string[]): CliOptions {
  const explicitTargets: string[] = [];
  const enforcedPrefixes: string[] = [];
  let minLines = 90;
  let minFuncs = 80;
  let all = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    let val = "";
    if (arg === "--target" || arg.startsWith("--target=")) {
      [val, i] = parseFlag("--target", argv, i);
      explicitTargets.push(normalizeTarget(val));
    } else if (arg === "--enforce" || arg.startsWith("--enforce=")) {
      [val, i] = parseFlag("--enforce", argv, i);
      for (const item of val.split(",")) if (item.trim()) enforcedPrefixes.push(item.trim());
    } else if (arg === "--min-lines" || arg.startsWith("--min-lines=")) {
      [val, i] = parseFlag("--min-lines", argv, i);
      minLines = parseNumberOption(arg, val);
    } else if (arg === "--min-funcs" || arg.startsWith("--min-funcs=")) {
      [val, i] = parseFlag("--min-funcs", argv, i);
      minFuncs = parseNumberOption(arg, val);
    } else if (arg === "--all") all = true;
    else if (arg.startsWith("-")) failArg(`Unknown flag: ${arg}`);
    else explicitTargets.push(normalizeTarget(arg));
  }

  const targets = all
    ? discoverScopedTargets()
    : explicitTargets.length > 0
      ? explicitTargets
      : ["packages/web-core"];
  const autoEnforced =
    enforcedPrefixes.length > 0
      ? enforcedPrefixes
      : all || explicitTargets.length > 0
        ? targets.filter((t) => existsSync(join(t, "src"))).map((t) => `${t}/src/`)
        : DEFAULT_ENFORCED_PREFIXES;
  return { targets, enforcedPrefixes: autoEnforced, minLines, minFuncs };
}

export function parseCoverageTable(output: string): CoverageRow[] {
  const rows: CoverageRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.includes("|") || /^(File |All files|---)/.test(trimmed)) continue;
    const parts = line.split("|").map((part) => part.trim());
    const file = parts[0] ?? "";
    const funcs = Number.parseFloat(parts[1] ?? "");
    const linesPct = Number.parseFloat(parts[2] ?? "");
    if (parts.length < 3 || !file || Number.isNaN(funcs) || Number.isNaN(linesPct)) continue;
    rows.push({ file, funcs, lines: linesPct, uncovered: parts[3] ?? "" });
  }
  return rows;
}

async function spawnCoverage(
  files: string[],
  scratchDir: string,
): Promise<{ exitCode: number; timedOut: boolean; combined: string }> {
  const id = ++nextTaskId;
  const stdoutPath = join(scratchDir, `stdout-${id}.log`);
  const stderrPath = join(scratchDir, `stderr-${id}.log`);
  const paths = files.map((file) => resolve(file));
  const proc = Bun.spawn(["bun", "test", "--coverage", "--timeout=20000", ...paths], {
    cwd: process.cwd(),
    env: { BUN_FEATURE_FLAG_DISABLE_ASYNC_TRANSPILER: "1", ...process.env },
    stdin: "ignore",
    stdout: Bun.file(stdoutPath),
    stderr: Bun.file(stderrPath),
  });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const exitCode = await Promise.race([
    proc.exited,
    new Promise<number>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGTERM");
        killTimer = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve(124);
        }, 3_000);
      }, COVERAGE_TIMEOUT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);
  const stdout = existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : "";
  const stderr = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
  for (const p of [stdoutPath, stderrPath]) {
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch {}
  }
  return { exitCode, timedOut, combined: `${stdout}\n${stderr}` };
}

function mergeRows(collected: Map<string, CoverageRow>, rows: CoverageRow[]): void {
  for (const row of rows) {
    const prev = collected.get(row.file);
    collected.set(
      row.file,
      !prev
        ? row
        : {
            file: row.file,
            funcs: Math.max(prev.funcs, row.funcs),
            lines: Math.max(prev.lines, row.lines),
            uncovered: prev.lines >= row.lines ? prev.uncovered : row.uncovered,
          },
    );
  }
}

async function runCoverageBatch(
  files: string[],
  scratchDir: string,
): Promise<{ exitCode: number; rows: CoverageRow[] }> {
  let res = await spawnCoverage(files, scratchDir);
  if (res.timedOut && files.length > 1) {
    const merged = new Map<string, CoverageRow>();
    for (const file of files) {
      let one = await spawnCoverage([file], scratchDir);
      if (one.timedOut) one = await spawnCoverage([file], scratchDir);
      if (one.timedOut || one.exitCode !== 0) {
        process.stderr.write(one.combined);
        return { exitCode: one.timedOut ? 124 : one.exitCode, rows: [] };
      }
      mergeRows(merged, parseCoverageTable(one.combined));
    }
    return { exitCode: 0, rows: Array.from(merged.values()) };
  }
  if (res.timedOut) res = await spawnCoverage(files, scratchDir);
  if (res.timedOut || res.exitCode !== 0) process.stderr.write(res.combined);
  return { exitCode: res.timedOut ? 124 : res.exitCode, rows: parseCoverageTable(res.combined) };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const scratchDir = mkdtempSync(join(tmpdir(), "agentx-coverage-"));
  const collected = new Map<string, CoverageRow>();
  try {
    for (const target of opts.targets) {
      console.log(`Running scoped coverage for ${target}...`);
      const files = collectTestFiles(target);
      for (const batch of [
        files.filter((f) => f.endsWith(".ts")),
        files.filter((f) => f.endsWith(".tsx")),
      ]) {
        if (batch.length === 0) continue;
        const res = await runCoverageBatch(batch, scratchDir);
        if (res.exitCode !== 0) {
          console.error(`Tests failed for coverage target: ${target}`);
          process.exit(res.exitCode);
        }
        mergeRows(collected, res.rows);
      }
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
  const failures: string[] = [];
  for (const prefix of opts.enforcedPrefixes) {
    const matched = Array.from(collected.values()).filter((r) => r.file.startsWith(prefix));
    if (matched.length === 0) {
      failures.push(`No coverage entries matched enforced prefix: ${prefix}`);
      continue;
    }
    for (const row of matched) {
      const ok = row.lines >= opts.minLines && row.funcs >= opts.minFuncs;
      console.log(
        `  ${ok ? "PASS" : "FAIL"} ${row.file}: funcs=${row.funcs.toFixed(2)}% lines=${row.lines.toFixed(2)}%`,
      );
      if (!ok) {
        failures.push(
          `${row.file}: funcs=${row.funcs.toFixed(2)}% (min ${opts.minFuncs}%), lines=${row.lines.toFixed(2)}% (min ${opts.minLines}%)`,
        );
      }
    }
  }
  if (failures.length > 0) {
    console.error("\nCoverage threshold failures:");
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log("\nAll enforced coverage thresholds passed.");
}

if (import.meta.main) await main();
