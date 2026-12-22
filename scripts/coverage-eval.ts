import { relative, resolve } from "node:path";

export interface LcovFileCoverage {
  lineMaps: Map<string, { executable: Set<number>; covered: Set<number> }>;
  funcs: Array<{ hit: number; found: number }>;
}

export interface CoverageThresholds {
  minLines: number;
  minFuncs: number;
  minUiLines: number;
  minUiFuncs: number;
  full: boolean;
}

const SOURCE_FILE_RE = /^(?:packages|plugins)\/[^/]+\/(?:(?:src|web)\/.*)?[^/]+\.[cm]?[jt]sx?$/;
const NON_PROD_RE = /\.(?:d|test|spec)\.[cm]?[jt]sx?$/;
const UI_COMPONENT_RE = /\.[cm]?[jt]sx$/;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export const isUiComponent = (path: string): boolean => UI_COMPONENT_RE.test(path);

export function isProductionSource(path: string): boolean {
  if (!SOURCE_FILE_RE.test(path) || NON_PROD_RE.test(path)) return false;
  const parts = path.split("/");
  return !parts.includes("tests") && !parts.includes("__tests__") && !parts.includes("__mocks__");
}

function runGit(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", "-c", "core.quotePath=false", ...args], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

export function parseUnifiedZeroDiff(
  diffText: string,
  targets: Set<string>,
): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  for (const file of targets) result.set(file, new Set<number>());
  let current: string | null = null;
  let remOld = 0;
  let remNew = 0;

  for (const raw of diffText.split(/\r?\n/)) {
    if (remOld > 0 || remNew > 0) {
      if (raw.startsWith("-")) remOld--;
      else if (raw.startsWith("+")) remNew--;
      else if (raw.startsWith(" ")) {
        remOld--;
        remNew--;
      }
      continue;
    }
    if (raw.startsWith("+++ b/")) {
      const candidate = raw.slice("+++ b/".length);
      current = result.has(candidate) ? candidate : null;
    } else if (raw.startsWith("@@ ") && current !== null) {
      const match = HUNK_RE.exec(raw);
      if (match) {
        remOld = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
        const newStart = Number.parseInt(match[3] ?? "0", 10);
        remNew = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
        const lines = result.get(current);
        if (lines && remNew > 0) {
          for (let n = newStart; n < newStart + remNew; n++) lines.add(n);
        }
      }
    }
  }
  return result;
}

export function collectModifiedDiffLines(
  base: string,
  baseExplicit: boolean,
  onError: (message: string) => never,
): Map<string, Set<number>> {
  const addedRes = runGit([
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--name-only",
    "-z",
    "--diff-filter=A",
    base,
  ]);
  const modRes = runGit([
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--name-only",
    "-z",
    "--diff-filter=MT",
    base,
  ]);
  if (!addedRes.ok || !modRes.ok) {
    if (baseExplicit) onError(`Unable to diff against --base ${base}: ${modRes.stderr.trim()}`);
    return new Map();
  }
  const added = new Set(addedRes.stdout.split("\0").filter(Boolean));
  const modified = new Set(
    modRes.stdout.split("\0").filter((p) => p && !added.has(p) && isProductionSource(p)),
  );
  if (modified.size === 0) return new Map();
  const diffRes = runGit([
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--unified=0",
    base,
    "--",
    ...Array.from(modified).sort(),
  ]);
  if (!diffRes.ok) {
    if (baseExplicit)
      onError(`Unable to read diff against --base ${base}: ${diffRes.stderr.trim()}`);
    return new Map();
  }
  return parseUnifiedZeroDiff(diffRes.stdout, modified);
}

export function mergeLcov(collected: Map<string, LcovFileCoverage>, lcovText: string): void {
  for (const record of lcovText.split("end_of_record")) {
    let file: string | null = null;
    let total: number | null = null;
    let hits: number | null = null;
    const executable = new Set<number>();
    const covered = new Set<number>();
    for (const raw of record.split(/\r?\n/)) {
      const idx = raw.indexOf(":");
      if (idx < 0) continue;
      const key = raw.slice(0, idx);
      const val = raw.slice(idx + 1);
      if (key === "SF") {
        file = relative(process.cwd(), resolve(val)).replaceAll("\\", "/");
      } else if (key === "DA" && file) {
        const [lineRaw, countRaw] = val.split(",");
        const lineno = Number.parseInt(lineRaw ?? "", 10);
        const count = Number.parseInt(countRaw ?? "", 10);
        if (Number.isFinite(lineno) && Number.isFinite(count)) {
          executable.add(lineno);
          if (count > 0) covered.add(lineno);
        }
      } else if (key === "FNF") total = Number.parseInt(val, 10);
      else if (key === "FNH") hits = Number.parseInt(val, 10);
    }
    if (!file || executable.size === 0 || total === null || hits === null) continue;
    let entry = collected.get(file);
    if (!entry) {
      entry = { lineMaps: new Map(), funcs: [] };
      collected.set(file, entry);
    }
    const mapKey = Array.from(executable)
      .sort((a, b) => a - b)
      .join(",");
    const existing = entry.lineMaps.get(mapKey);
    if (!existing) entry.lineMaps.set(mapKey, { executable, covered });
    else for (const n of covered) existing.covered.add(n);
    entry.funcs.push({ hit: hits, found: total });
  }
}

function bestRatio(candidates: Array<{ covered: number; total: number }>): {
  covered: number;
  total: number;
} {
  let best = candidates[0] ?? { covered: 0, total: 0 };
  for (const item of candidates.slice(1)) {
    const lhs = item.covered * best.total;
    const rhs = best.covered * item.total;
    if (lhs > rhs || (lhs === rhs && item.total > best.total)) best = item;
  }
  return best;
}

export function evaluateFileCoverage(
  file: string,
  cov: LcovFileCoverage | undefined,
  diffLines: Set<number> | undefined,
  opts: CoverageThresholds,
): string | null {
  const minLines = isUiComponent(file) ? opts.minUiLines : opts.minLines;
  const minFuncs = isUiComponent(file) ? opts.minUiFuncs : opts.minFuncs;

  if (!opts.full && diffLines !== undefined) {
    if (diffLines.size === 0) {
      console.log(`  PASS ${file}: changed lines 0/0 (no added or modified lines)`);
      return null;
    }
    if (!cov || cov.lineMaps.size === 0) return `${file}: missing line coverage`;
    const candidates: Array<{ covered: number; total: number }> = [];
    for (const { executable, covered } of cov.lineMaps.values()) {
      let total = 0;
      let hit = 0;
      for (const n of diffLines) {
        if (executable.has(n)) {
          total++;
          if (covered.has(n)) hit++;
        }
      }
      if (total > 0) candidates.push({ covered: hit, total });
    }
    if (candidates.length === 0) {
      console.log(`  PASS ${file}: changed lines 0/0 (no executable changes)`);
      return null;
    }
    const { covered, total } = bestRatio(candidates);
    const pct = (covered / total) * 100;
    const ok = pct + 1e-9 >= minLines;
    console.log(
      `  ${ok ? "PASS" : "FAIL"} ${file}: changed lines=${covered}/${total} (${pct.toFixed(2)}%, min ${minLines}%)`,
    );
    return ok ? null : `${file}: changed lines=${pct.toFixed(2)}% (min ${minLines}%)`;
  }

  if (!cov || cov.lineMaps.size === 0 || cov.funcs.length === 0) {
    return `${file}: missing line or function coverage`;
  }
  const { covered, total } = bestRatio(
    Array.from(cov.lineMaps.values()).map((m) => ({
      covered: m.covered.size,
      total: m.executable.size,
    })),
  );
  const hit = Math.max(...cov.funcs.map((f) => f.hit));
  const found = Math.max(...cov.funcs.map((f) => f.found));
  const linesPct = (covered / total) * 100;
  const funcsPct = found === 0 ? 100 : (hit / found) * 100;
  const ok = linesPct + 1e-9 >= minLines && funcsPct + 1e-9 >= minFuncs;
  console.log(
    `  ${ok ? "PASS" : "FAIL"} ${file}: funcs=${funcsPct.toFixed(2)}% lines=${linesPct.toFixed(2)}% (min ${minFuncs}%/${minLines}%)`,
  );
  return ok
    ? null
    : `${file}: funcs=${funcsPct.toFixed(2)}% (min ${minFuncs}%), lines=${linesPct.toFixed(2)}% (min ${minLines}%)`;
}
