import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative } from "node:path";

interface TestBatch {
  pkgDir: string;
  label: string;
  targets: string[];
  largestFileBytes: number;
  timeoutMs: number;
}

interface TestCounts {
  pass: number;
  skip: number;
  fail: number;
}

interface PackageBucket extends TestCounts {
  pkgDir: string;
  totalFiles: number;
  remainingBatches: number;
  startedAt: number;
}

interface PackageSummary extends TestCounts {
  pkgDir: string;
  files: number;
  durationMs: number;
}

const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx)$/;
const DEFAULT_BATCH_SIZE = 4;
const DEFAULT_JOBS = defaultJobs();
const DEFAULT_TIMEOUT_MS = 90_000;
const HEAVY_CLI_TIMEOUT_MS = 150_000;

let nextTaskId = 0;

function defaultJobs(): number {
  let cpus = availableParallelism();
  // Bun 1.3.8 reports the host CPU count even under taskset. Count the bits
  // allowed by the Linux scheduler, keeping the OS estimate as an upper bound.
  if (process.platform === "linux") {
    try {
      const mask = readFileSync("/proc/self/status", "utf8").match(
        /^Cpus_allowed:\s*([\da-f,]+)/m,
      )?.[1];
      if (mask) {
        const bits = BigInt(`0x${mask.replaceAll(",", "")}`).toString(2);
        cpus = Math.min(cpus, bits.replaceAll("0", "").length);
      }
    } catch {
      // /proc can be unavailable in restricted environments.
    }
  }
  return Math.min(8, Math.max(1, cpus));
}

function collectTestFiles(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "dist-web" || entry === ".git") {
      continue;
    }
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTestFiles(full));
    } else if (TEST_FILE_RE.test(entry)) {
      results.push(relative(process.cwd(), full).replaceAll("\\", "/"));
    }
  }
  return results.sort();
}

function discoverWorkspaceDirs(): string[] {
  const dirs: string[] = [];
  for (const parent of ["packages", "plugins"]) {
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent).sort()) {
      const full = join(parent, entry);
      if (statSync(full).isDirectory()) {
        dirs.push(full);
      }
    }
  }
  return dirs;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function buildBatchesForPackage(pkgDir: string, files: string[]): TestBatch[] {
  const tsFiles = files.filter((f) => f.endsWith(".ts"));
  const tsxFiles = files.filter((f) => f.endsWith(".tsx"));
  const batches: TestBatch[] = [];
  const timeoutMs = pkgDir === "packages/cli" ? HEAVY_CLI_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;

  for (const [extLabel, group] of [
    [".ts", tsFiles],
    [".tsx", tsxFiles],
  ] as const) {
    if (group.length === 0) continue;
    const batchSize =
      pkgDir === "packages/cli"
        ? 1
        : pkgDir === "packages/kernel" || pkgDir === "packages/web-core"
          ? DEFAULT_BATCH_SIZE
          : group.length;
    const chunks = chunkArray(group, batchSize);
    for (const [idx, targets] of chunks.entries()) {
      const suffix = chunks.length > 1 ? ` ${extLabel}#${idx + 1}` : extLabel;
      batches.push({
        pkgDir,
        label: `${pkgDir}${tsFiles.length > 0 && tsxFiles.length > 0 ? suffix : chunks.length > 1 ? ` #${idx + 1}` : ""}`,
        targets,
        largestFileBytes: Math.max(...targets.map((file) => statSync(file).size)),
        timeoutMs,
      });
    }
  }

  return batches;
}

function parseBunTestCounts(output: string): TestCounts {
  const passMatch = output.match(/^\s*(\d+)\s+pass\s*$/m);
  const skipMatch = output.match(/^\s*(\d+)\s+skip\s*$/m);
  const failMatch = output.match(/^\s*(\d+)\s+fail\s*$/m);
  return {
    pass: passMatch?.[1] ? Number.parseInt(passMatch[1], 10) : 0,
    skip: skipMatch?.[1] ? Number.parseInt(skipMatch[1], 10) : 0,
    fail: failMatch?.[1] ? Number.parseInt(failMatch[1], 10) : 0,
  };
}

function parseCliArgs(argv: string[]): { filters: string[]; jobs: number } {
  const filters: string[] = [];
  let jobsRaw = process.env.AGENTX_TEST_JOBS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--jobs=")) {
      jobsRaw = arg.slice("--jobs=".length);
    } else if (arg === "--jobs" && argv[i + 1]) {
      jobsRaw = argv[++i];
    } else if (!arg.startsWith("-")) {
      filters.push(arg);
    }
  }

  const parsedJobs = jobsRaw ? Number.parseInt(jobsRaw, 10) : DEFAULT_JOBS;
  const jobs =
    Number.isFinite(parsedJobs) && parsedJobs >= 1 ? Math.floor(parsedJobs) : DEFAULT_JOBS;
  return { filters, jobs };
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // ignore cleanup errors
  }
}

async function spawnBunTest(
  targets: string[],
  timeoutMs: number,
  scratchDir: string,
): Promise<{
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
}> {
  const taskId = ++nextTaskId;
  // CLI and provider tests can create same-named mock peers in the same millisecond.
  const batchTmp = mkdtempSync(join(scratchDir, "batch-"));
  const stdoutPath = join(scratchDir, `stdout-${taskId}.log`);
  const stderrPath = join(scratchDir, `stderr-${taskId}.log`);
  const startedAt = performance.now();
  // Each concurrent Bun process writes its own lcov.info. Never reuse a timed-out batch.
  const root = process.env.AGENTX_COVERAGE_DIR;
  const dir = root ? join(root, String(taskId)) : undefined;
  const coverage = dir ? ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`] : [];
  // Cold DOM imports can exceed Bun's 5s hook timeout even without instrumentation.
  const timeout = dir || targets.some((file) => file.endsWith(".tsx")) ? ["--timeout=20000"] : [];
  // Pass exact paths so Bun doesn't walk the entire repository for every batch.
  const paths = targets.map((file) => `./${file}`);
  const proc = Bun.spawn(["bun", "test", ...coverage, ...timeout, ...paths], {
    cwd: process.cwd(),
    // A Bun 1.3.8 transpiler worker can spin before the first test timeout starts.
    env: { BUN_FEATURE_FLAG_DISABLE_ASYNC_TRANSPILER: "1", ...process.env, TMPDIR: batchTmp },
    stdin: "ignore",
    stdout: Bun.file(stdoutPath),
    stderr: Bun.file(stderrPath),
  });

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const exitCode = await Promise.race([
    proc.exited,
    new Promise<number>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGTERM");
        forceKillTimer = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve(124);
        }, 3_000);
      }, timeoutMs);
    }),
  ]);

  if (timer) clearTimeout(timer);
  if (forceKillTimer) clearTimeout(forceKillTimer);

  const stdout = existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : "";
  const stderr = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
  safeUnlink(stdoutPath);
  safeUnlink(stderrPath);
  if (dir && (timedOut || exitCode !== 0)) safeUnlink(join(dir, "lcov.info"));
  if (dir && !timedOut && exitCode === 0 && !existsSync(join(dir, "lcov.info"))) {
    throw new Error(`Missing coverage report for ${targets.join(", ")}`);
  }

  return {
    exitCode,
    timedOut,
    stdout,
    stderr,
    durationMs: performance.now() - startedAt,
  };
}

class BatchFailureError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

async function runBatch(batch: TestBatch, scratchDir: string): Promise<TestCounts> {
  const result = await spawnBunTest(batch.targets, batch.timeoutMs, scratchDir);
  const counts = parseBunTestCounts(`${result.stdout}\n${result.stderr}`);
  if (result.timedOut || result.exitCode !== 0) {
    const reason = result.timedOut ? `timeout=${batch.timeoutMs}ms` : `exit=${result.exitCode}`;
    throw new BatchFailureError(
      `FAIL ${batch.label} (${reason}, ${counts.pass} pass, ${counts.skip} skip, ${counts.fail} fail, ${(result.durationMs / 1000).toFixed(2)}s)\nFiles: ${batch.targets.join(", ")}`,
      result.exitCode === 0 ? 1 : result.exitCode,
      result.stdout,
      result.stderr,
    );
  }

  return counts;
}

async function main(): Promise<void> {
  const { filters, jobs } = parseCliArgs(process.argv.slice(2));
  const workspaceDirs = discoverWorkspaceDirs();
  const filteredDirs =
    filters.length > 0
      ? workspaceDirs.filter((dir) =>
          filters.some((f) => dir === f || dir.startsWith(`${f}/`) || f.startsWith(`${dir}/`)),
        )
      : workspaceDirs;

  const buckets = new Map<string, PackageBucket>();
  const queue: TestBatch[] = [];

  for (const pkgDir of filteredDirs) {
    const files = collectTestFiles(pkgDir);
    if (files.length === 0) continue;
    const filteredFiles =
      filters.length > 0
        ? files.filter((file) =>
            filters.some(
              (f) =>
                file === f ||
                file.startsWith(`${f}/`) ||
                pkgDir === f ||
                pkgDir.startsWith(`${f}/`),
            ),
          )
        : files;
    if (filteredFiles.length === 0) continue;

    const batches = buildBatchesForPackage(pkgDir, filteredFiles);
    buckets.set(pkgDir, {
      pkgDir,
      totalFiles: filteredFiles.length,
      remainingBatches: batches.length,
      startedAt: 0,
      pass: 0,
      skip: 0,
      fail: 0,
    });
    queue.push(...batches);
  }

  if (queue.length === 0) {
    console.error("No test suites found matching filters.");
    process.exit(1);
  }

  const workerCount = Math.min(jobs, queue.length);
  // Start large integration suites early. Use the largest file so a batch of
  // small tests doesn't outrank a single long-running subprocess suite.
  queue.sort((a, b) => b.largestFileBytes - a.largestFileBytes);
  console.log(
    `Running ${buckets.size} workspace package(s) (${queue.length} batch(es), jobs=${workerCount})...`,
  );

  const scratchDir = mkdtempSync(join(tmpdir(), "agentx-test-runner-"));
  const summaries: PackageSummary[] = [];
  const totalStart = performance.now();
  let queueIndex = 0;
  const failures: BatchFailureError[] = [];

  async function worker(): Promise<void> {
    for (;;) {
      if (failures.length) return;
      const idx = queueIndex++;
      const batch = queue[idx];
      if (!batch) return;

      const bucket = buckets.get(batch.pkgDir);
      if (bucket && bucket.startedAt === 0) {
        bucket.startedAt = performance.now();
      }

      try {
        const counts = await runBatch(batch, scratchDir);
        if (!bucket) continue;
        bucket.pass += counts.pass;
        bucket.skip += counts.skip;
        bucket.fail += counts.fail;
        bucket.remainingBatches -= 1;
        if (bucket.remainingBatches === 0) {
          const durationMs = performance.now() - bucket.startedAt;
          console.log(
            `PASS ${bucket.pkgDir}: ${bucket.pass} pass, ${bucket.skip} skip, ${bucket.fail} fail across ${bucket.totalFiles} file(s) [${(durationMs / 1000).toFixed(2)}s]`,
          );
          summaries.push({
            pkgDir: bucket.pkgDir,
            pass: bucket.pass,
            skip: bucket.skip,
            fail: bucket.fail,
            files: bucket.totalFiles,
            durationMs,
          });
        }
      } catch (err) {
        // Stop scheduling new work, but retain evidence from every in-flight batch.
        failures.push(
          err instanceof BatchFailureError
            ? err
            : new BatchFailureError(err instanceof Error ? err.message : String(err), 1, "", ""),
        );
        return;
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }

  for (const err of failures) {
    if (err.stdout) process.stdout.write(err.stdout);
    if (err.stderr) process.stderr.write(err.stderr);
  }
  for (const err of failures) console.error(err.message);
  if (failures[0]) process.exit(failures[0].exitCode);

  const totalPass = summaries.reduce((sum, s) => sum + s.pass, 0);
  const totalSkip = summaries.reduce((sum, s) => sum + s.skip, 0);
  const totalFail = summaries.reduce((sum, s) => sum + s.fail, 0);
  const totalFiles = summaries.reduce((sum, s) => sum + s.files, 0);
  const totalSecs = ((performance.now() - totalStart) / 1000).toFixed(2);

  console.log(
    `\nAll ${summaries.length} workspace package(s) passed: ${totalPass} pass, ${totalSkip} skip, ${totalFail} fail across ${totalFiles} file(s) in ${totalSecs}s.`,
  );
}

await main();
