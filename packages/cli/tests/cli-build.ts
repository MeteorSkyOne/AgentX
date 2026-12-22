import { afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function verifiedBinary(): string | undefined {
  // verify publishes the link only after its isolated build exits successfully.
  const binary = process.env.AGENTX_VERIFY_BINARY;
  return binary && existsSync(binary) ? binary : undefined;
}

// Standalone tests still exercise a real CLI. Build in a clean process: the
// in-process bundler can stall or reuse closed descriptors after SQLite tests.
async function build(outfile: string, mode: "--target=bun" | "--compile"): Promise<void> {
  const entry = resolve(import.meta.dir, "../src/index.ts");
  const proc = Bun.spawn([process.execPath, "build", entry, mode, "--outfile", outfile], {
    env: { ...process.env, GOMAXPROCS: "2" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, errors] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0 || !existsSync(outfile)) throw new Error(`CLI build failed (${code}): ${errors}`);
}

// Each suite prepares at most one immutable command. Keep data directories,
// ports and CLI processes independent for every test.
export function createCliFixture() {
  let dir: string | undefined;
  let command: Promise<string[]> | undefined;
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function prepare(): Promise<string[]> {
    const shared = verifiedBinary();
    if (shared) return [shared];
    dir = mkdtempSync(join(tmpdir(), "agentx-cli-bundle-"));
    const entry = join(dir, "index.js");
    await build(entry, "--target=bun");
    return [process.execPath, entry];
  }

  return () => (command ??= prepare());
}

export async function installerBinary() {
  const shared = verifiedBinary();
  if (shared) return { path: shared, [Symbol.dispose]() {} };

  const dist = resolve(import.meta.dir, "../../../dist");
  mkdirSync(dist, { recursive: true });
  const path = join(dist, `.test-agentx-installer-${crypto.randomUUID()}`);
  const remove = () => rmSync(path, { force: true });
  try {
    await build(path, "--compile");
    return { path, [Symbol.dispose]: remove };
  } catch (error) {
    remove();
    throw error;
  }
}
