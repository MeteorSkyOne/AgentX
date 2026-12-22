import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Plugin, type ResolvedConfig, rolldownVersion, version } from "vite";

const workerEntry =
  /^(.*\/node_modules\/monaco-editor)\/esm\/vs\/(?:editor\/editor|language\/(?:typescript\/ts|json\/json|css\/css|html\/html))\.worker\.js$/;

// Hash the shared Monaco sources once per build, before Rolldown starts loading them.
function fingerprint(root: string, config: ResolvedConfig): string {
  const hash = createHash("sha256").update(
    JSON.stringify([
      process.version,
      version,
      rolldownVersion,
      config.mode,
      config.env,
      config.define,
      config.oxc,
      config.build.target,
      config.build.minify,
      config.base,
    ]),
  );
  const files = [
    resolve(import.meta.dirname, "../../bun.lock"),
    ...config.configFileDependencies,
    join(root, "package.json"),
  ];
  for (const file of readdirSync(join(root, "esm"), { recursive: true, withFileTypes: true })) {
    if (file.isFile()) files.push(join(file.parentPath, file.name));
  }
  for (const file of files.sort()) {
    const bytes = readFileSync(file);
    hash.update(JSON.stringify([file, bytes.length])).update(bytes);
  }
  return hash.digest("hex");
}

function checksum(key: string, code: string): string {
  return createHash("sha256").update(key).update(code).digest("hex");
}

interface CacheEntry {
  file: string;
  key: string;
}

function readCache({ file, key }: CacheEntry): string | undefined {
  try {
    const data = readFileSync(file, "utf8");
    const code = data.slice(data.indexOf("\n") + 1);
    if (code && data.startsWith(`${checksum(key, code)}\n`)) return code;
  } catch {
    // Missing or inaccessible caches are normal on a fresh checkout.
  }
}

function writeCache({ file, key }: CacheEntry, code: string): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    try {
      writeFileSync(temp, `${checksum(key, code)}\n${code}`);
      renameSync(temp, file);
    } catch {
      rmSync(temp, { force: true });
    }
  } catch {
    // Never fail a production build on a read-only checkout or a concurrent cache cleanup.
  }
}

export function monacoWorkerCache(): Plugin {
  return {
    name: "agentx-monaco-workers",
    apply: "build",
    config(options) {
      if (options.worker?.plugins) return;
      // Vite creates a fresh plugin instance for each ?worker and new URL() request.
      // Share only within this build, even if two Vite builds run in the same process.
      const tasks = new Map<string, Promise<string | undefined>>();
      const keys = new Map<string, string>();
      return { worker: { plugins: () => [workerPlugin(tasks, keys)] } };
    },
  };
}

function workerPlugin(
  tasks: Map<string, Promise<string | undefined>>,
  keys: Map<string, string>,
): Plugin {
  let config: ResolvedConfig;
  let cached: string | undefined;
  let finish: ((code?: string) => void) | undefined;
  let disk: CacheEntry | undefined;
  let root: string;
  let entry: string | undefined;
  return {
    name: "agentx-monaco-worker-cache",
    configResolved(resolved) {
      config = resolved;
    },
    buildStart({ input }) {
      if (Array.isArray(input) && input.length === 1) entry = input[0];
    },
    async load(id) {
      if (id !== entry) return;
      const match = workerEntry.exec(id);
      if (!match?.[1]) return;
      const { build, worker, logger } = config;
      if (
        build.watch ||
        build.sourcemap ||
        worker.format !== "iife" ||
        Object.keys(worker.rolldownOptions).length
      ) {
        return;
      }
      root = match[1];
      const pending = tasks.get(id);
      if (pending) {
        cached = await pending;
        if (cached) logger.info(`Monaco: shared ${basename(id)}`);
      } else {
        try {
          const digest = keys.get(root) ?? fingerprint(root, config);
          keys.set(root, digest);
          disk = {
            file: join(config.cacheDir, "agentx-monaco", basename(id)),
            key: `${digest}:${id}`,
          };
          cached = readCache(disk);
        } catch {
          // If the inputs cannot be fingerprinted, still deduplicate within this build.
        }
        const task = cached
          ? Promise.resolve(cached)
          : new Promise<string | undefined>((resolve) => {
              finish = resolve;
            });
        tasks.set(id, task);
        logger.info(`Monaco: ${cached ? "cached" : "building"} ${basename(id)}`);
      }
      // Avoid parsing a multi-MB bundle again. Rolldown still names and hashes the final
      // code supplied by renderChunk, and Vite handles both forms of worker URL.
      if (cached) return "self.onmessage = null;";
    },
    renderChunk: {
      order: "post",
      handler() {
        if (cached) return { code: cached, map: null };
      },
    },
    generateBundle(_, bundle) {
      if (!finish) return;
      const output = Object.values(bundle);
      const chunk = output[0];
      if (output.length !== 1 || chunk?.type !== "chunk") return;
      for (const id of this.getModuleIds()) {
        if (!id.startsWith(`${root}/esm/`)) return;
      }
      finish(chunk.code);
      if (disk) writeCache(disk, chunk.code);
    },
    closeBundle() {
      // Release waiters even when bundling failed or produced additional assets.
      finish?.();
    },
  };
}
