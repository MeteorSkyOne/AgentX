import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, createLogger, type InlineConfig } from "vite";
import { monacoWorkerCache } from "../monacoWorkerCache.ts";

let root: string;
let language: string;
let cache: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agentx-worker-"));
  cache = join(root, "cache", "agentx-monaco");
  const monaco = join(root, "node_modules", "monaco-editor");
  language = join(monaco, "esm/vs/language/json");
  mkdirSync(language, { recursive: true });
  writeFileSync(join(monaco, "package.json"), '{"version":"1.0.0"}');
  writeFileSync(join(language, "value.js"), 'export const value = "one";');
  writeFileSync(
    join(language, "json.worker.js"),
    'import { value } from "./value.js"; self.onmessage = () => postMessage(value);',
  );
  writeFileSync(
    join(language, "workerManager.js"),
    'new Worker(new URL("json.worker.js", import.meta.url), {type: "module"});',
  );
  writeFileSync(join(root, "index.html"), '<script type="module" src="/main.js"></script>');
  writeFileSync(
    join(root, "main.js"),
    `import "./node_modules/monaco-editor/esm/vs/language/json/workerManager.js";
     import Json from "./node_modules/monaco-editor/esm/vs/language/json/json.worker.js?worker";
     new Json();`,
  );
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

async function bundle(options: InlineConfig = {}) {
  const log: string[] = [];
  const logger = createLogger("silent");
  logger.info = (line) => {
    if (line.startsWith("Monaco: ")) log.push(line);
  };
  const result = await build({
    root,
    cacheDir: join(root, "cache"),
    configFile: false,
    customLogger: logger,
    plugins: [monacoWorkerCache()],
    ...options,
    build: { write: false, ...options.build },
  });
  if (!("output" in result)) throw new Error("Expected a single build");
  const files = Object.fromEntries(
    result.output.map((item) => [item.fileName, item.type === "asset" ? item.source : item.code]),
  );
  return { files, log };
}

const cold = ["Monaco: building json.worker.js", "Monaco: shared json.worker.js"];
const warm = ["Monaco: cached json.worker.js", "Monaco: shared json.worker.js"];

test("both worker import styles share one compilation and preserve Vite's bytes and URLs", async () => {
  const expected = await bundle({ plugins: [] });
  expect(Object.keys(expected.files).filter((name) => name.includes(".worker-"))).toHaveLength(1);
  expect(await bundle()).toEqual({ files: expected.files, log: cold });
  expect(await bundle()).toEqual({ files: expected.files, log: warm });
  expect(readdirSync(cache)).toEqual(["json.worker.js"]);
});

test("invalidates on transitive source and build changes and repairs a damaged record", async () => {
  const first = await bundle();
  writeFileSync(join(language, "value.js"), 'export const value = "two";');
  const second = await bundle();
  expect(second.log).toEqual(cold);
  expect(second.files).not.toEqual(first.files);
  const options = { build: { minify: false } };
  const changed = await bundle(options);
  expect(changed.log).toEqual(cold);
  expect(changed.files).toEqual((await bundle({ ...options, plugins: [] })).files);
  writeFileSync(join(cache, "json.worker.js"), `${"0".repeat(64)}\ninvalid code`);
  expect(await bundle(options)).toEqual(changed);
  expect(await bundle(options)).toEqual({ files: changed.files, log: warm });
});

test("parallel builds publish complete records, even with the same destination", async () => {
  const [left, right] = await Promise.all([bundle(), bundle()]);
  expect(left.files).toEqual(right.files);
  expect(await bundle()).toEqual({ files: left.files, log: warm });
  expect(readdirSync(cache)).toEqual(["json.worker.js"]);
});

test("unwritable caches and unsupported build modes retain native worker output", async () => {
  const expected = await bundle({ plugins: [] });
  const mapped = await bundle({ build: { sourcemap: true } });
  expect(mapped.log).toEqual([]);
  expect(existsSync(cache)).toBe(false);
  mkdirSync(join(cache, "json.worker.js"), { recursive: true });
  expect(await bundle()).toEqual({ files: expected.files, log: cold });
  expect(readdirSync(cache)).toEqual(["json.worker.js"]);
  rmSync(cache, { recursive: true });
  writeFileSync(cache, "not a directory");
  expect(await bundle()).toEqual({ files: expected.files, log: cold });
});

test("workers outside Monaco and untracked dependencies bypass the disk cache", async () => {
  writeFileSync(join(root, "external.js"), 'export const value = "outside";');
  writeFileSync(join(language, "value.js"), 'export { value } from "/external.js";');
  const expected = await bundle({ plugins: [] });
  expect((await bundle()).files).toEqual(expected.files);
  expect(existsSync(cache)).toBe(false);
  writeFileSync(join(root, "json.worker.js"), "self.onmessage = () => postMessage(1);");
  writeFileSync(join(root, "main.js"), 'import Json from "./json.worker.js?worker"; new Json();');
  expect(await bundle()).toEqual(await bundle({ plugins: [] }));
  expect(existsSync(cache)).toBe(false);
});

test("failed worker builds do not leave a reusable entry", async () => {
  writeFileSync(join(language, "value.js"), "export const value = ;");
  await expect(bundle()).rejects.toThrow();
  expect(existsSync(cache)).toBe(false);
  writeFileSync(join(language, "value.js"), 'export const value = "fixed";');
  expect((await bundle()).log).toEqual(cold);
});
