import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createKernel } from "@agentx/kernel";
import {
  createOutOfProcessPlugin,
  type PluginDefinition,
  PluginManifestSchema,
} from "@agentx/plugin-sdk";
import { assembleAgentX, runCli } from "../src/cli.ts";
import { classifyPluginSource, pluginIdToDirName } from "../src/plugin-installer.ts";
import { installerBinary } from "./cli-build.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const EXAMPLE_PY_DIR = resolve(REPO_ROOT, "plugins/example-python-hello");

async function execBin(
  cmd: string[],
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

async function execCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    writeOut: (s) => {
      stdout += s;
    },
    writeErr: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

async function runCmd(cmd: string[], cwd?: string): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${code}): ${stderr || stdout}`);
  }
}

describe("CLI plugin installer & management (local / git / npm) (M3 Batch 8 TDD)", () => {
  test("classifies plugin sources safely and rejects option injection or invalid IDs", () => {
    expect(() => classifyPluginSource("--upload-pack=evil")).toThrow();
    expect(() => classifyPluginSource("git+--upload-pack=evil")).toThrow();
    expect(() => pluginIdToDirName("../escape")).toThrow();
    expect(pluginIdToDirName("my-plugin")).toBe("my-plugin");
    expect(pluginIdToDirName("@acme/my-plugin")).toBe("@acme__my-plugin");
    expect(classifyPluginSource("https://github.com/example/plugin.git").source).toBe("git");
    expect(classifyPluginSource("git@github.com:example/plugin.git").source).toBe("git");
    expect(classifyPluginSource("@acme/agentx-plugin@1.0.0").source).toBe("npm");
    expect(classifyPluginSource("npm:my-plugin@2.0.0")).toEqual({
      source: "npm",
      target: "my-plugin@2.0.0",
    });
  });

  test("installs local in-process plugin (with web entry & configJsonSchema) and Python out-of-process plugin, handles --force, disable/enable, and remove", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-local-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const pluginsDir = join(dataDir, "plugins");
    const srcPlugin = join(dir, "src-local-widget");
    mkdirSync(join(srcPlugin, "web"), { recursive: true });

    writeFileSync(
      join(srcPlugin, "index.js"),
      `export default {
  manifest: {
    id: "local-widget",
    name: "Local Widget",
    version: "1.0.0",
    description: "Local test widget",
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: [],
    inject: { required: [], optional: [] },
    permissions: [],
    entry: { web: "web/entry.js" },
    configJsonSchema: {
      type: "object",
      properties: { greeting: { type: "string", minLength: 1 } },
      required: ["greeting"]
    }
  },
  setup() {}
};\n`,
    );
    writeFileSync(
      join(srcPlugin, "web", "entry.js"),
      `export function setupWeb(host) {
  return host.registerSlot("settings.sections", {
    id: "local-widget-settings",
    pluginId: "local-widget",
    label: "Local Widget",
    component: () => null,
  });
}\n`,
    );

    try {
      // 1. Install local in-process plugin
      const inst1 = await execCli([
        "plugin",
        "install",
        srcPlugin,
        "--data-dir",
        dataDir,
        "--json",
      ]);
      expect(inst1.code).toBe(0);
      expect(JSON.parse(inst1.stdout)).toMatchObject({
        id: "local-widget",
        version: "1.0.0",
        source: "local",
        mode: "in-process",
        enabled: true,
      });

      // 2. Duplicate install without --force fails
      const dup = await execCli(["plugin", "install", srcPlugin, "--data-dir", dataDir]);
      expect(dup.code).toBe(1);
      expect(dup.stderr).toContain("--force");

      // 3. Offline disable persists across --force reinstall
      const dis = await execCli(["plugin", "disable", "local-widget", "--data-dir", dataDir]);
      expect(dis.code).toBe(0);
      writeFileSync(
        join(srcPlugin, "index.js"),
        readFileSync(join(srcPlugin, "index.js"), "utf8").replace("1.0.0", "1.1.0"),
      );
      const reinst = await execCli([
        "plugin",
        "install",
        srcPlugin,
        "--data-dir",
        dataDir,
        "--force",
        "--json",
      ]);
      expect(reinst.code).toBe(0);
      expect(JSON.parse(reinst.stdout)).toMatchObject({
        id: "local-widget",
        version: "1.1.0",
        enabled: false,
      });

      // 4. Install official Python out-of-process example plugin
      const instPy = await execCli([
        "plugin",
        "install",
        EXAMPLE_PY_DIR,
        "--data-dir",
        dataDir,
        "--json",
      ]);
      expect(instPy.code).toBe(0);
      expect(JSON.parse(instPy.stdout)).toMatchObject({
        id: "example-python-hello",
        source: "local",
        mode: "out-of-process",
        enabled: true,
      });

      // 5. Assemble kernel: disabled local-widget stays registered, example-python-hello starts active
      const kernel = await assembleAgentX({ dbPath, dataDir, pluginsDir });
      try {
        const startRes = await kernel.start();
        expect(startRes.failed).toEqual([]);
        expect(kernel.engine.getSnapshot("local-widget").state).toBe("registered");
        expect(kernel.engine.getSnapshot("example-python-hello").state).toBe("active");
        expect(kernel.pluginManager.getPlugin("local-widget")).toMatchObject({
          id: "local-widget",
          version: "1.1.0",
          source: "local",
          enabled: false,
          hasWebEntry: true,
        });
      } finally {
        await kernel.shutdown();
      }

      // 6. List and remove
      const listRes = await execCli(["plugin", "list", "--data-dir", dataDir, "--json"]);
      expect(listRes.code).toBe(0);
      const listed = JSON.parse(listRes.stdout) as Array<{ id: string; source: string }>;
      expect(listed.some((p) => p.id === "local-widget" && p.source === "local")).toBe(true);
      expect(listed.some((p) => p.id === "roadmap" && p.source === "builtin")).toBe(true);

      // Cannot remove builtin plugin
      const badRm = await execCli(["plugin", "remove", "roadmap", "--data-dir", dataDir]);
      expect(badRm.code).toBe(1);

      // Remove installed plugin cleanly
      const rmRes = await execCli([
        "plugin",
        "remove",
        "local-widget",
        "--data-dir",
        dataDir,
        "--json",
      ]);
      expect(rmRes.code).toBe(0);
      expect(existsSync(join(pluginsDir, "local-widget"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects escaping symlinks, escaping entry.web, and builtin ID collisions without leaving staging debris", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-sec-"));
    const dataDir = join(dir, "data");
    const pluginsDir = join(dataDir, "plugins");
    const outsideSecret = join(dir, "outside.js");
    writeFileSync(outsideSecret, "export const leaked = 1;\n");

    // 1. Escaping symlink
    const symPlugin = join(dir, "sym-plugin");
    mkdirSync(symPlugin, { recursive: true });
    writeFileSync(
      join(symPlugin, "index.js"),
      `export default { manifest: { id: "sym-plugin", name: "Sym", version: "1.0.0" }, setup() {} };\n`,
    );
    symlinkSync(outsideSecret, join(symPlugin, "escape.js"));

    // 2. Builtin collision
    const collidePlugin = join(dir, "collide-roadmap");
    mkdirSync(collidePlugin, { recursive: true });
    writeFileSync(
      join(collidePlugin, "index.js"),
      `export default { manifest: { id: "roadmap", name: "Fake Roadmap", version: "9.9.9" }, setup() {} };\n`,
    );

    // 3. Escaping entry.web
    const badWebPlugin = join(dir, "bad-web");
    mkdirSync(badWebPlugin, { recursive: true });
    writeFileSync(
      join(badWebPlugin, "index.js"),
      `export default { manifest: { id: "bad-web", name: "Bad Web", version: "1.0.0", entry: { web: "../outside.js" } }, setup() {} };\n`,
    );

    try {
      const r1 = await execCli(["plugin", "install", symPlugin, "--data-dir", dataDir]);
      expect(r1.code).toBe(1);
      expect(r1.stderr).toContain("escapes");

      const r2 = await execCli(["plugin", "install", collidePlugin, "--data-dir", dataDir]);
      expect(r2.code).toBe(1);
      expect(r2.stderr).toContain("built-in");

      const r3 = await execCli(["plugin", "install", badWebPlugin, "--data-dir", dataDir]);
      expect(r3.code).toBe(1);
      expect(r3.stderr).toContain("escapes");

      // Zero staging directories or installed plugin directories left behind
      if (existsSync(pluginsDir)) {
        const remaining = await Array.fromAsync(
          new Bun.Glob("*").scan({ cwd: pluginsDir, dot: true }),
        );
        expect(remaining).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("installs a real plugin from a local bare Git repository via git clone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-git-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const pluginsDir = join(dataDir, "plugins");
    const workRepo = join(dir, "work-repo");
    const bareRepo = join(dir, "git-hello.git");
    mkdirSync(workRepo, { recursive: true });

    try {
      await runCmd(["git", "init", "--bare", bareRepo]);
      await runCmd(["git", "init"], workRepo);
      await runCmd(["git", "config", "user.email", "test@example.com"], workRepo);
      await runCmd(["git", "config", "user.name", "Test User"], workRepo);
      writeFileSync(
        join(workRepo, "index.js"),
        `export default {
  manifest: {
    id: "git-hello",
    name: "Git Hello Plugin",
    version: "0.2.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: [],
    inject: { required: [], optional: [] },
    permissions: []
  },
  setup() {}
};\n`,
      );
      await runCmd(["git", "add", "."], workRepo);
      await runCmd(["git", "commit", "-m", "init"], workRepo);
      await runCmd(["git", "remote", "add", "origin", bareRepo], workRepo);
      await runCmd(["git", "push", "origin", "HEAD:refs/heads/main"], workRepo);
      await runCmd(["git", "--git-dir", bareRepo, "symbolic-ref", "HEAD", "refs/heads/main"]);

      const gitUrl = `git+${pathToFileURL(bareRepo).href}`;
      const res = await execCli(["plugin", "install", gitUrl, "--data-dir", dataDir, "--json"]);
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout)).toMatchObject({
        id: "git-hello",
        version: "0.2.0",
        source: "git",
      });
      expect(existsSync(join(pluginsDir, "git-hello", ".git"))).toBe(false);

      const kernel = await assembleAgentX({ dbPath, dataDir, pluginsDir });
      try {
        expect((await kernel.start()).failed).toEqual([]);
        expect(kernel.pluginManager.getPlugin("git-hello")).toMatchObject({
          id: "git-hello",
          source: "git",
          state: "active",
          enabled: true,
        });
      } finally {
        await kernel.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("installs a real plugin from an npm registry tarball via bun add", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-npm-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const pluginsDir = join(dataDir, "plugins");
    const pkgRoot = join(dir, "pkg-src", "package");
    const tgzPath = join(dir, "agentx-npm-hello-1.0.0.tgz");
    mkdirSync(pkgRoot, { recursive: true });

    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "agentx-npm-hello",
        version: "1.0.0",
        type: "module",
        main: "index.js",
      }),
    );
    writeFileSync(
      join(pkgRoot, "index.js"),
      `export default {
  manifest: {
    id: "npm-hello",
    name: "NPM Hello Plugin",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: [],
    inject: { required: [], optional: [] },
    permissions: []
  },
  setup() {}
};\n`,
    );

    await runCmd(["tar", "-czf", tgzPath, "-C", join(dir, "pkg-src"), "package"]);
    const tgzBytes = readFileSync(tgzPath);
    const shasum = createHash("sha1").update(tgzBytes).digest("hex");
    const integrity = `sha512-${createHash("sha512").update(tgzBytes).digest("base64")}`;

    const registryServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/agentx-npm-hello") {
          return Response.json({
            name: "agentx-npm-hello",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "agentx-npm-hello",
                version: "1.0.0",
                dist: {
                  tarball: `${url.origin}/tarballs/agentx-npm-hello-1.0.0.tgz`,
                  shasum,
                  integrity,
                },
              },
            },
          });
        }
        if (url.pathname === "/tarballs/agentx-npm-hello-1.0.0.tgz") {
          return new Response(tgzBytes, {
            headers: { "content-type": "application/gzip" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const registryUrl = registryServer.url.toString().replace(/\/$/, "");
      const res = await execCli([
        "plugin",
        "install",
        "agentx-npm-hello@1.0.0",
        "--data-dir",
        dataDir,
        "--registry",
        registryUrl,
        "--json",
      ]);
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout)).toMatchObject({
        id: "npm-hello",
        version: "1.0.0",
        source: "npm",
      });

      const kernel = await assembleAgentX({ dbPath, dataDir, pluginsDir });
      try {
        expect((await kernel.start()).failed).toEqual([]);
        expect(kernel.pluginManager.getPlugin("npm-hello")).toMatchObject({
          id: "npm-hello",
          source: "npm",
          state: "active",
          enabled: true,
        });
      } finally {
        await kernel.shutdown();
      }
    } finally {
      registryServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R1 P1 #1 & P2 #1: compiled single binary installs scoped npm plugin with same-scope sibling dep and git plugin with deps, and activates both", async () => {
    using binary = await installerBinary();
    const testBinPath = binary.path;
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-bin-install-"));

    // Prepare @review/utils and @review/demo tarballs
    const makePkgTarball = async (
      pkgName: string,
      files: Record<string, string>,
    ): Promise<{ bytes: Uint8Array<ArrayBuffer>; shasum: string; integrity: string }> => {
      const safe = pkgName.replace(/[^a-z0-9]/gi, "_");
      const base = join(dir, `tar-${safe}`);
      const pkgDir = join(base, "package");
      mkdirSync(pkgDir, { recursive: true });
      for (const [rel, content] of Object.entries(files)) {
        writeFileSync(join(pkgDir, rel), content);
      }
      const tgz = join(dir, `${safe}.tgz`);
      await runCmd(["tar", "-czf", tgz, "-C", base, "package"]);
      const raw = readFileSync(tgz);
      const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
      bytes.set(raw);
      return {
        bytes,
        shasum: createHash("sha1").update(bytes).digest("hex"),
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      };
    };

    const utilsTgz = await makePkgTarball("@review/utils", {
      "package.json": JSON.stringify({
        name: "@review/utils",
        version: "1.0.0",
        type: "module",
        main: "index.js",
      }),
      "index.js": `export default "UTILS_OK_123";\n`,
    });

    const demoManifest = {
      id: "scoped-demo",
      name: "Scoped Demo",
      version: "1.0.0",
      engineVersion: "^2.0.0",
      mode: "in-process",
      provides: [],
      inject: { required: [], optional: [] },
      permissions: [],
    };
    const demoTgz = await makePkgTarball("@review/demo", {
      "package.json": JSON.stringify({
        name: "@review/demo",
        version: "1.0.0",
        type: "module",
        main: "index.js",
        dependencies: { "@review/utils": "1.0.0" },
      }),
      "plugin.json": JSON.stringify(demoManifest),
      "index.js": `import val from "@review/utils";
export default {
  manifest: ${JSON.stringify(demoManifest)},
  setup(ctx) {
    ctx.provide("scoped.demo.val", { val });
  }
};\n`,
    });

    const registryRequests: string[] = [];
    const registryServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const key = decodeURIComponent(url.pathname.slice(1));
        registryRequests.push(key);
        if (key === "@review/demo") {
          return Response.json({
            name: "@review/demo",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "@review/demo",
                version: "1.0.0",
                main: "index.js",
                dependencies: { "@review/utils": "1.0.0" },
                dist: {
                  tarball: `${url.origin}/tar/demo.tgz`,
                  shasum: demoTgz.shasum,
                  integrity: demoTgz.integrity,
                },
              },
            },
          });
        }
        if (key === "@review/utils") {
          return Response.json({
            name: "@review/utils",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "@review/utils",
                version: "1.0.0",
                main: "index.js",
                dist: {
                  tarball: `${url.origin}/tar/utils.tgz`,
                  shasum: utilsTgz.shasum,
                  integrity: utilsTgz.integrity,
                },
              },
            },
          });
        }
        if (key === "tar/demo.tgz") {
          return new Response(demoTgz.bytes, { headers: { "content-type": "application/gzip" } });
        }
        if (key === "tar/utils.tgz") {
          return new Response(utilsTgz.bytes, { headers: { "content-type": "application/gzip" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const npmDataDir = join(dir, "npm-data");
      const registryUrl = registryServer.url.toString().replace(/\/$/, "");
      const npmInstall = await execBin(
        [
          testBinPath,
          "plugin",
          "install",
          "npm:@review/demo@1.0.0",
          "--data-dir",
          npmDataDir,
          "--registry",
          registryUrl,
          "--json",
        ],
        dir,
      );
      expect(npmInstall.code).toBe(0);
      expect(registryRequests).toContain("@review/demo");
      expect(registryRequests).toContain("@review/utils");
      expect(existsSync(join(npmDataDir, "plugins/scoped-demo/node_modules/@review/utils"))).toBe(
        true,
      );

      // Verify runtime import & activation of scoped npm plugin with sibling dependency
      const npmKernel = await assembleAgentX({
        dbPath: join(npmDataDir, "agentx.db"),
        dataDir: npmDataDir,
        pluginsDir: join(npmDataDir, "plugins"),
      });
      try {
        expect((await npmKernel.start()).failed).toEqual([]);
        expect(npmKernel.engine.getSnapshot("scoped-demo").state).toBe("active");
      } finally {
        await npmKernel.shutdown();
      }

      // Prepare git repo with a real local file: production dependency
      const gitRepo = join(dir, "git-with-deps");
      mkdirSync(join(gitRepo, "helper-pkg"), { recursive: true });
      writeFileSync(
        join(gitRepo, "helper-pkg/package.json"),
        JSON.stringify({ name: "helper-pkg", version: "1.0.0", type: "module", main: "index.js" }),
      );
      writeFileSync(join(gitRepo, "helper-pkg/index.js"), `export default 42;\n`);
      const gitManifest = {
        id: "git-with-deps",
        name: "Git With Deps",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: [], optional: [] },
        permissions: [],
      };
      writeFileSync(
        join(gitRepo, "package.json"),
        JSON.stringify({
          name: "review-git-with-deps",
          version: "1.0.0",
          type: "module",
          dependencies: { "helper-pkg": "file:./helper-pkg" },
        }),
      );
      writeFileSync(join(gitRepo, "plugin.json"), JSON.stringify(gitManifest));
      writeFileSync(
        join(gitRepo, "index.js"),
        `import answer from "helper-pkg";
export default {
  manifest: ${JSON.stringify(gitManifest)},
  setup() {
    if (answer !== 42) throw new Error("missing dep");
  }
};\n`,
      );
      await runCmd(["git", "init", "-q"], gitRepo);
      await runCmd(["git", "config", "user.email", "test@example.com"], gitRepo);
      await runCmd(["git", "config", "user.name", "Test User"], gitRepo);
      await runCmd(["git", "add", "."], gitRepo);
      await runCmd(["git", "commit", "-qm", "init"], gitRepo);

      const gitDataDir = join(dir, "git-data");
      const gitInstall = await execBin(
        [
          testBinPath,
          "plugin",
          "install",
          `git+${pathToFileURL(gitRepo).href}`,
          "--data-dir",
          gitDataDir,
          "--json",
        ],
        dir,
      );
      expect(gitInstall.code).toBe(0);
      expect(existsSync(join(gitDataDir, "plugins/git-with-deps/node_modules/helper-pkg"))).toBe(
        true,
      );

      const gitKernel = await assembleAgentX({
        dbPath: join(gitDataDir, "agentx.db"),
        dataDir: gitDataDir,
        pluginsDir: join(gitDataDir, "plugins"),
      });
      try {
        expect((await gitKernel.start()).failed).toEqual([]);
        expect(gitKernel.engine.getSnapshot("git-with-deps").state).toBe("active");
      } finally {
        await gitKernel.shutdown();
      }
    } finally {
      registryServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("R1 P1 #2: remove and --force install verify directory ownership and refuse unmanaged, manual, or foreign-ID directories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-owner-"));
    const dataDir = join(dir, "data");
    const pluginsDir = join(dataDir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });

    try {
      // 1. Manually placed directory named "work" whose plugin.json declares id "other"
      const workDir = join(pluginsDir, "work");
      mkdirSync(workDir, { recursive: true });
      const otherManifest = {
        id: "other",
        name: "Other",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: [], optional: [] },
        permissions: [],
      };
      writeFileSync(join(workDir, "plugin.json"), JSON.stringify(otherManifest));
      writeFileSync(
        join(workDir, "index.js"),
        `export default { manifest: ${JSON.stringify(otherManifest)}, setup() {} };\n`,
      );
      writeFileSync(join(workDir, "notes.txt"), "keep me");

      // 2. Non-plugin arbitrary directory named "scratch"
      const scratchDir = join(pluginsDir, "scratch");
      mkdirSync(scratchDir, { recursive: true });
      writeFileSync(join(scratchDir, "important.txt"), "do not delete");

      // remove "work" MUST fail and preserve work/ + notes.txt
      const rmWrongId = await execCli(["plugin", "remove", "work", "--data-dir", dataDir]);
      expect(rmWrongId.code).toBe(1);
      expect(existsSync(join(workDir, "notes.txt"))).toBe(true);

      // remove "other" MUST also refuse because work/ is manually placed (not CLI-managed)
      const rmManual = await execCli(["plugin", "remove", "other", "--data-dir", dataDir]);
      expect(rmManual.code).toBe(1);
      expect(existsSync(join(workDir, "notes.txt"))).toBe(true);

      // remove "scratch" MUST refuse because it is not a plugin directory
      const rmPlain = await execCli(["plugin", "remove", "scratch", "--data-dir", dataDir]);
      expect(rmPlain.code).toBe(1);
      expect(existsSync(join(scratchDir, "important.txt"))).toBe(true);

      // --force install of plugin "work" MUST refuse to overwrite manually placed work/ (id="other")
      const srcWork = join(dir, "src-work");
      mkdirSync(srcWork, { recursive: true });
      writeFileSync(
        join(srcWork, "index.js"),
        `export default { manifest: { id: "work", name: "Work", version: "1.0.0" }, setup() {} };\n`,
      );
      const forceOverManual = await execCli([
        "plugin",
        "install",
        srcWork,
        "--data-dir",
        dataDir,
        "--force",
      ]);
      expect(forceOverManual.code).toBe(1);
      expect(readFileSync(join(workDir, "notes.txt"), "utf8")).toBe("keep me");

      // --force install of plugin "scratch" MUST refuse to overwrite unmanaged non-plugin dir
      const srcScratch = join(dir, "src-scratch");
      mkdirSync(srcScratch, { recursive: true });
      writeFileSync(
        join(srcScratch, "index.js"),
        `export default { manifest: { id: "scratch", name: "Scratch", version: "1.0.0" }, setup() {} };\n`,
      );
      const forceOverPlain = await execCli([
        "plugin",
        "install",
        srcScratch,
        "--data-dir",
        dataDir,
        "--force",
      ]);
      expect(forceOverPlain.code).toBe(1);
      expect(readFileSync(join(scratchDir, "important.txt"), "utf8")).toBe("do not delete");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 P1 #3: fresh install, --force upgrade, and remove roll back filesystem when SQLite write fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-rollback-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const pluginsDir = join(dataDir, "plugins");

    const makeLocalSrc = (id: string, version: string): string => {
      const p = join(dir, `src-${id}-${version}`);
      mkdirSync(p, { recursive: true });
      const manifest = {
        id,
        name: id,
        version,
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: [], optional: [] },
        permissions: [],
      };
      writeFileSync(join(p, "plugin.json"), JSON.stringify(manifest));
      writeFileSync(
        join(p, "index.js"),
        `export default { manifest: ${JSON.stringify(manifest)}, setup() {} };\n`,
      );
      return p;
    };

    try {
      // 1. Install v1.0.0 cleanly (initializes DB schema too)
      const v1 = makeLocalSrc("rollback-demo", "1.0.0");
      expect((await execCli(["plugin", "install", v1, "--data-dir", dataDir])).code).toBe(0);

      // 2. Fresh install of another plugin fails on BEFORE INSERT trigger -> dir rolled back
      {
        const db = new Database(dbPath);
        db.exec(
          `CREATE TRIGGER reject_insert BEFORE INSERT ON plugins BEGIN SELECT RAISE(ABORT, 'insert blocked'); END;`,
        );
        db.close();
      }
      const fresh = makeLocalSrc("fresh-fail", "1.0.0");
      const freshRes = await execCli(["plugin", "install", fresh, "--data-dir", dataDir]);
      expect(freshRes.code).toBe(1);
      expect(existsSync(join(pluginsDir, "fresh-fail"))).toBe(false);

      // 3. --force upgrade v1 -> v2 fails on BEFORE UPDATE trigger -> v1 restored on disk & DB
      {
        const db = new Database(dbPath);
        db.exec("DROP TRIGGER reject_insert;");
        db.exec(
          `CREATE TRIGGER reject_update BEFORE UPDATE ON plugins BEGIN SELECT RAISE(ABORT, 'update blocked'); END;`,
        );
        db.close();
      }
      const v2 = makeLocalSrc("rollback-demo", "2.0.0");
      const upgRes = await execCli(["plugin", "install", v2, "--data-dir", dataDir, "--force"]);
      expect(upgRes.code).toBe(1);
      const diskAfterUpg = JSON.parse(
        readFileSync(join(pluginsDir, "rollback-demo/plugin.json"), "utf8"),
      ) as { version: string };
      expect(diskAfterUpg.version).toBe("1.0.0");
      {
        const db = new Database(dbPath);
        const row = db.query("SELECT version FROM plugins WHERE id = 'rollback-demo'").get() as {
          version: string;
        } | null;
        expect(row?.version).toBe("1.0.0");
        db.exec("DROP TRIGGER reject_update;");
        db.exec(
          `CREATE TRIGGER reject_delete BEFORE DELETE ON plugins BEGIN SELECT RAISE(ABORT, 'delete blocked'); END;`,
        );
        db.close();
      }

      // 4. remove fails on BEFORE DELETE trigger -> dir restored on disk & DB intact
      const rmRes = await execCli(["plugin", "remove", "rollback-demo", "--data-dir", dataDir]);
      expect(rmRes.code).toBe(1);
      expect(existsSync(join(pluginsDir, "rollback-demo/plugin.json"))).toBe(true);
      {
        const db = new Database(dbPath);
        const row = db.query("SELECT version FROM plugins WHERE id = 'rollback-demo'").get() as {
          version: string;
        } | null;
        expect(row?.version).toBe("1.0.0");
        db.exec("DROP TRIGGER reject_delete;");
        db.close();
      }

      // 5. After dropping trigger, remove succeeds cleanly and leaves no backup dirs
      expect(
        (await execCli(["plugin", "remove", "rollback-demo", "--data-dir", dataDir])).code,
      ).toBe(0);
      expect(existsSync(join(pluginsDir, "rollback-demo"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 P1 #4 & P2 #2: enforces manifest identity, isolates disabled broken/missing-dep plugins at startup, and preserves SQLite metadata across agentx mcp", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-identity-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const pluginsDir = join(dataDir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });

    try {
      // 1. P2 #2: install Python plugin then run `agentx mcp` tools/list -> DB source/mode/manifest preserved
      const instPy = await execCli([
        "plugin",
        "install",
        EXAMPLE_PY_DIR,
        "--data-dir",
        dataDir,
        "--json",
      ]);
      expect(instPy.code).toBe(0);
      const readPyRow = () => {
        const db = new Database(dbPath);
        try {
          return db
            .query(
              "SELECT source, mode, enabled, length(manifest_json) AS mlen FROM plugins WHERE id = 'example-python-hello'",
            )
            .get() as { source: string; mode: string; enabled: number; mlen: number } | null;
        } finally {
          db.close();
        }
      };
      const beforeMcp = readPyRow();
      expect(beforeMcp?.source).toBe("local");
      expect(beforeMcp?.mode).toBe("out-of-process");

      let mcpOut = "";
      const mcpInput = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'),
          );
          controller.close();
        },
      });
      const mcpCode = await runCli(["mcp", "--data-dir", dataDir], {
        input: mcpInput,
        writeOut: (s) => {
          mcpOut += s;
        },
        writeErr: () => {},
      });
      expect(mcpCode).toBe(0);
      expect(mcpOut).toContain("py_echo");
      expect(readPyRow()).toEqual(beforeMcp);

      // 2. P1 #4a: install rejects plugin.json ID !== index.js manifest.id
      const mismatchSrc = join(dir, "src-mismatch");
      mkdirSync(mismatchSrc, { recursive: true });
      const oldManifest = {
        id: "old-name",
        name: "Mismatch",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: [], optional: [] },
        permissions: [],
      };
      const newManifest = { ...oldManifest, id: "new-name" };
      const sideEffectFile = join(dir, "side-effect-ran");
      writeFileSync(join(mismatchSrc, "plugin.json"), JSON.stringify(oldManifest));
      writeFileSync(
        join(mismatchSrc, "index.js"),
        `import { writeFileSync } from "node:fs";
export default {
  manifest: ${JSON.stringify(newManifest)},
  setup() { writeFileSync(${JSON.stringify(sideEffectFile)}, "ran"); }
};\n`,
      );
      const mismatchInstall = await execCli([
        "plugin",
        "install",
        mismatchSrc,
        "--data-dir",
        dataDir,
      ]);
      expect(mismatchInstall.code).toBe(1);
      expect(mismatchInstall.stderr).toMatch(/mismatch/i);

      // Even if manually placed in pluginsDir, mismatched plugin NEVER executes setup() and never registers new-name
      const manualMismatch = join(pluginsDir, "manual-mismatch");
      mkdirSync(manualMismatch, { recursive: true });
      writeFileSync(join(manualMismatch, "plugin.json"), JSON.stringify(oldManifest));
      writeFileSync(
        join(manualMismatch, "index.js"),
        `import { writeFileSync } from "node:fs";
export default {
  manifest: ${JSON.stringify(newManifest)},
  setup() { writeFileSync(${JSON.stringify(sideEffectFile)}, "ran"); }
};\n`,
      );

      // 3. P1 #4b: disabled plugin throwing at top-level (offline recovery) does NOT crash startup
      const crashySrc = join(dir, "src-crashy");
      mkdirSync(crashySrc, { recursive: true });
      const crashyManifest = {
        id: "crashy-plugin",
        name: "Crashy",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: [], optional: [] },
        permissions: [],
      };
      writeFileSync(join(crashySrc, "plugin.json"), JSON.stringify(crashyManifest));
      writeFileSync(
        join(crashySrc, "index.js"),
        `export default { manifest: ${JSON.stringify(crashyManifest)}, setup() {} };\n`,
      );
      expect((await execCli(["plugin", "install", crashySrc, "--data-dir", dataDir])).code).toBe(0);
      writeFileSync(
        join(pluginsDir, "crashy-plugin/index.js"),
        `throw new Error("module top-level crash");\nexport default { manifest: ${JSON.stringify(crashyManifest)}, setup() {} };\n`,
      );
      expect(
        (await execCli(["plugin", "disable", "crashy-plugin", "--data-dir", dataDir])).code,
      ).toBe(0);

      // 4. P1 #4c: disabled plugin with missing required service does NOT block startup
      const missingDepSrc = join(dir, "src-missing-dep");
      mkdirSync(missingDepSrc, { recursive: true });
      const missingDepManifest = {
        id: "needs-missing-svc",
        name: "Needs Missing Svc",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: ["nonexistent-service"], optional: [] },
        permissions: [],
      };
      writeFileSync(join(missingDepSrc, "plugin.json"), JSON.stringify(missingDepManifest));
      writeFileSync(
        join(missingDepSrc, "index.js"),
        `export default { manifest: ${JSON.stringify(missingDepManifest)}, setup() {} };\n`,
      );
      expect(
        (await execCli(["plugin", "install", missingDepSrc, "--data-dir", dataDir])).code,
      ).toBe(0);
      expect(
        (await execCli(["plugin", "disable", "needs-missing-svc", "--data-dir", dataDir])).code,
      ).toBe(0);

      // Start host: succeeds without crashing, mismatched setup never ran, disabled plugins stay registered
      const kernel = await assembleAgentX({ dbPath, dataDir, pluginsDir });
      try {
        const res = await kernel.start();
        expect(existsSync(sideEffectFile)).toBe(false);
        expect(kernel.pluginManager.getPlugin("new-name")).toBeNull();
        expect(kernel.engine.getSnapshot("crashy-plugin").state).toBe("registered");
        expect(kernel.engine.getSnapshot("needs-missing-svc").state).toBe("registered");
        expect(kernel.engine.getSnapshot("roadmap").state).toBe("active");
        expect(res.failed.some((f) => f.id === "old-name")).toBe(true);
      } finally {
        await kernel.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R2 P1 #1 & P2 #1: disabled missing-dep or duplicate-provider plugin never breaks Kernel shutdown of real Python plugin or consumer/provider start order", async () => {
    const pyManifest = PluginManifestSchema.parse(
      JSON.parse(readFileSync(join(EXAMPLE_PY_DIR, "plugin.json"), "utf8")),
    );

    for (const mode of ["missing", "duplicate"] as const) {
      const kernel = createKernel({ dbPath: ":memory:" });
      const pm = kernel.pluginManager;
      const reg = (id: string, required: string[] = [], provides: string[] = []) =>
        pm.registerPlugin({
          manifest: {
            id,
            name: id,
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides,
            inject: { required, optional: [] },
            permissions: [],
          },
          setup(ctx) {
            for (const svc of provides) ctx.provide(svc, { ok: true });
          },
        });

      pm.registerPlugin(createOutOfProcessPlugin(pyManifest, { pluginDir: EXAMPLE_PY_DIR }), {
        source: "local",
      });
      reg("consumer", ["svc"]);
      reg("provider", [], ["svc"]);
      reg(
        "disabled-probe",
        mode === "missing" ? ["absent-svc"] : [],
        mode === "duplicate" ? ["svc"] : [],
      );
      pm.syncWithDatabase();
      await pm.disablePlugin("disabled-probe");

      try {
        const startRes = await kernel.start();
        expect(startRes.failed).toEqual([]);
        expect(startRes.started).toContain("consumer");
        expect(startRes.started).toContain("provider");
        expect(startRes.started).toContain("example-python-hello");

        const health = (await (
          await kernel.httpApp.request("/api/plugins/example-python-hello/health")
        ).json()) as { pid: number };
        expect(health.pid).toBeGreaterThan(0);

        await kernel.shutdown();

        expect(kernel.engine.getSnapshot("provider").state).toBe("stopped");
        expect(kernel.engine.getSnapshot("consumer").state).toBe("stopped");
        expect(kernel.engine.getSnapshot("example-python-hello").state).toBe("stopped");
        expect(existsSync(`/proc/${health.pid}`)).toBe(false);
        expect(kernel.mcp.get("py_echo")).toBeUndefined();
      } finally {
        await kernel.shutdown();
      }
    }
  }, 20_000);

  test("R2 P1 #2, #3, #5, #6 & P2 #2: protects inconsistent/corrupt metadata, blocks cross-dir duplicate IDs, cancels lazy import before setup, isolates corrupt disabled manifest, and honors entry.server in MCP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r2-"));

    try {
      // 1. P1 #2: inconsistent .agentx-install.json (id != manifest.id) & corrupt plugin.json block remove and --force
      {
        const dataDir = join(dir, "p1-2");
        const src = join(dir, "src-other");
        mkdirSync(src, { recursive: true });
        const m = {
          id: "other",
          name: "Other",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: [], optional: [] },
          permissions: [],
        };
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
        const dest = join(dataDir, "plugins/other");
        writeFileSync(join(dest, "notes.txt"), "preserve");

        // Corrupt outer id to "work" while manifest.id remains "other"
        const metaPath = join(dest, ".agentx-install.json");
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
        writeFileSync(metaPath, JSON.stringify({ ...meta, id: "work" }));

        expect((await execCli(["plugin", "remove", "work", "--data-dir", dataDir])).code).toBe(1);
        expect(existsSync(join(dest, "notes.txt"))).toBe(true);

        // Restore valid meta, then corrupt plugin.json -> both remove and --force install MUST refuse
        writeFileSync(metaPath, JSON.stringify(meta));
        writeFileSync(join(dest, "plugin.json"), '{"id":"');
        expect((await execCli(["plugin", "remove", "other", "--data-dir", dataDir])).code).toBe(1);
        expect(
          (await execCli(["plugin", "install", src, "--data-dir", dataDir, "--force"])).code,
        ).toBe(1);
        expect(existsSync(join(dest, "notes.txt"))).toBe(true);
      }

      // 2. P1 #5: cross-directory duplicate ID (manual work/ or moved managed work/) blocks install so host starts cleanly
      for (const variant of ["manual-dup", "moved-managed"] as const) {
        const dataDir = join(dir, `p1-5-${variant}`);
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(dir, `src-dup-${variant}`);
        mkdirSync(src, { recursive: true });
        const m = {
          id: "dup-probe",
          name: "Dup Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: [], optional: [] },
          permissions: [],
        };
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
        );

        if (variant === "manual-dup") {
          mkdirSync(join(pluginsDir, "work"), { recursive: true });
          writeFileSync(join(pluginsDir, "work/plugin.json"), JSON.stringify(m));
          writeFileSync(
            join(pluginsDir, "work/index.js"),
            `export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
          );
        } else {
          expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
          const { renameSync } = await import("node:fs");
          renameSync(join(pluginsDir, "dup-probe"), join(pluginsDir, "work"));
        }

        const dupRes = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(dupRes.code).toBe(1);

        const kernel = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await kernel.start()).failed).toEqual([]);
          expect(kernel.engine.getSnapshot("dup-probe").state).toBe("active");
        } finally {
          await kernel.shutdown();
        }
      }

      // 3. P1 #6: disabled installed plugin with corrupt plugin.json does NOT crash host startup
      {
        const dataDir = join(dir, "p1-6");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(dir, "src-corrupt");
        mkdirSync(src, { recursive: true });
        const m = {
          id: "corrupt-disabled",
          name: "Corrupt Disabled",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: [], optional: [] },
          permissions: [],
        };
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
        expect(
          (await execCli(["plugin", "disable", "corrupt-disabled", "--data-dir", dataDir])).code,
        ).toBe(0);
        writeFileSync(
          join(pluginsDir, "corrupt-disabled/plugin.json"),
          '{"id":"corrupt-disabled",',
        );

        const kernel = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await kernel.start()).failed).toEqual([]);
          expect(kernel.engine.getSnapshot("corrupt-disabled").state).toBe("registered");
          await expect(kernel.pluginManager.enablePlugin("corrupt-disabled")).rejects.toThrow();
        } finally {
          await kernel.shutdown();
        }
      }

      // 4. P1 #3: lazy import canceled by disable returns promptly and NEVER runs real setup()
      {
        const dataDir = join(dir, "p1-3");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(dir, "src-lazy");
        const delayFlag = join(dir, "lazy-delay");
        const markFile = join(dir, "lazy-loading");
        const setupLog = join(dir, "lazy-setup-log");
        mkdirSync(src, { recursive: true });
        const m = {
          id: "lazy-cancel",
          name: "Lazy Cancel",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: [], optional: [] },
          permissions: [],
        };
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(
          join(src, "index.js"),
          `import { existsSync, writeFileSync } from "node:fs";
if (existsSync(${JSON.stringify(delayFlag)})) {
  writeFileSync(${JSON.stringify(markFile)}, "loading");
  await Bun.sleep(280);
}
export default {
  manifest: ${JSON.stringify(m)},
  async setup(ctx) {
    writeFileSync(${JSON.stringify(setupLog)}, JSON.stringify({ aborted: ctx.signal.aborted }));
    await Bun.sleep(900);
  }
};\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
        expect(
          (await execCli(["plugin", "disable", "lazy-cancel", "--data-dir", dataDir])).code,
        ).toBe(0);
        writeFileSync(delayFlag, "1");

        const kernel = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await kernel.start()).failed).toEqual([]);
          const enablePromise = kernel.pluginManager.enablePlugin("lazy-cancel");
          for (let i = 0; i < 200 && !existsSync(markFile); i++) {
            await Bun.sleep(5);
          }
          expect(existsSync(markFile)).toBe(true);
          const t0 = Date.now();
          const disablePromise = kernel.pluginManager.disablePlugin("lazy-cancel");
          await Promise.all([enablePromise, disablePromise]);
          expect(Date.now() - t0).toBeLessThan(220);
          await Bun.sleep(320);
          expect(existsSync(setupLog)).toBe(false);
          expect(kernel.engine.getSnapshot("lazy-cancel").state).toBe("stopped");
        } finally {
          await kernel.shutdown();
        }
      }

      // 5. P2 #2: `agentx mcp` honors declared entry.server="main.js" even when index.js also exists
      {
        const dataDir = join(dir, "p2-2");
        const src = join(dir, "src-mcp-entry");
        mkdirSync(src, { recursive: true });
        const m = {
          id: "mcp-custom-entry",
          name: "MCP Custom Entry",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          entry: { server: "main.js" },
          provides: [],
          inject: { required: ["mcp"], optional: [] },
          permissions: ["mcp:register"],
          contributes: { mcpTools: ["custom_demo"] },
        };
        const makeEntry = (label: string) => `export default {
  manifest: ${JSON.stringify(m)},
  async setup(ctx) {
    await ctx.effect(() => ctx.service("mcp").register({
      name: "custom_demo",
      pluginId: "mcp-custom-entry",
      description: "custom demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(label)} }] }),
    }));
  }
};\n`;
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(join(src, "main.js"), makeEntry("MAIN"));
        writeFileSync(join(src, "index.js"), makeEntry("INDEX"));
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        let mcpOut = "";
        const mcpInput = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"custom_demo","arguments":{}}}\n',
              ),
            );
            controller.close();
          },
        });
        const mcpCode = await runCli(["mcp", "--data-dir", dataDir], {
          input: mcpInput,
          writeOut: (s) => {
            mcpOut += s;
          },
          writeErr: () => {},
        });
        expect(mcpCode).toBe(0);
        expect(mcpOut).toContain('"text":"MAIN"');
        expect(mcpOut).not.toContain('"text":"INDEX"');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R3 P1 #3, #4, #5 & P2 #2: blocks all local ID conflicts, enforces manifest consistency across install/start/lazy-enable, isolates disabled standalone plugins, and rejects corrupt/null manifests consistently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r3-"));
    try {
      const baseManifest = {
        id: "probe",
        name: "Probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: [] as string[], optional: [] as string[] },
        permissions: [] as string[],
        entry: { server: "index.js" },
        contributes: { mcpTools: ["probe_demo"] },
      };

      // 1. P1 #3: All local plugin forms block conflicting install before creating destination
      for (const variant of [
        "standalone-file",
        "standalone-sidecar",
        "manual-index-only",
        "manual-corrupt-meta",
      ] as const) {
        const sub = join(dir, `conflict-${variant}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const sidecarImportMark = join(sub, "sidecar-imported");
        const existingCode = `import { writeFileSync } from "node:fs";
${variant === "standalone-sidecar" ? `writeFileSync(${JSON.stringify(sidecarImportMark)}, "imported");` : ""}
export default { manifest: ${JSON.stringify(baseManifest)}, setup() {} };\n`;
        writeFileSync(join(src, "plugin.json"), JSON.stringify(baseManifest));
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(baseManifest)}, setup() {} };\n`,
        );

        if (variant === "standalone-file") {
          writeFileSync(join(pluginsDir, "work.js"), existingCode);
        } else if (variant === "standalone-sidecar") {
          writeFileSync(join(pluginsDir, "work.js"), existingCode);
          writeFileSync(join(pluginsDir, "work.plugin.json"), JSON.stringify(baseManifest));
        } else if (variant === "manual-index-only") {
          mkdirSync(join(pluginsDir, "work"), { recursive: true });
          writeFileSync(join(pluginsDir, "work/index.js"), existingCode);
        } else {
          mkdirSync(join(pluginsDir, "work"), { recursive: true });
          writeFileSync(join(pluginsDir, "work/index.js"), existingCode);
          writeFileSync(join(pluginsDir, "work/plugin.json"), JSON.stringify(baseManifest));
          writeFileSync(join(pluginsDir, "work/.agentx-install.json"), "{");
        }

        const res = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(res.code).toBe(1);
        expect(existsSync(join(pluginsDir, "probe"))).toBe(false);
        if (variant === "standalone-sidecar") {
          expect(existsSync(sidecarImportMark)).toBe(false);
        }

        // Host must still assemble and start cleanly after rejected install
        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          const started = await k.start();
          expect(started.failed).toEqual([]);
          expect(k.engine.getSnapshot("probe").state).toBe("active");
        } finally {
          await k.shutdown();
        }
      }

      // 2. P1 #4: Bidirectional manifest mismatch rejected at install, normal start, AND disabled -> lazy HTTP enable
      for (const direction of ["module-has-dep", "file-has-dep", "perm-mismatch"] as const) {
        const sub = join(dir, `mismatch-${direction}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const setupLog = join(sub, "setup.log");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const fileManifest = structuredClone(baseManifest);
        const modManifest = structuredClone(baseManifest);
        if (direction === "module-has-dep") {
          modManifest.inject.required = ["absent"];
        } else if (direction === "file-has-dep") {
          fileManifest.inject.required = ["absent"];
        } else {
          modManifest.permissions = ["mcp:register"];
        }

        const modCode = `import { writeFileSync } from "node:fs";
export default {
  manifest: ${JSON.stringify(modManifest)},
  setup() { writeFileSync(${JSON.stringify(setupLog)}, "ran"); }
};\n`;
        writeFileSync(join(src, "plugin.json"), JSON.stringify(fileManifest));
        writeFileSync(join(src, "index.js"), modCode);

        // Install MUST reject mismatched manifests upfront
        const badInstall = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(badInstall.code).toBe(1);
        expect(existsSync(join(pluginsDir, "probe"))).toBe(false);

        // Even if manually placed or edited after install, neither normal start nor lazy HTTP enable runs setup()
        const manualDir = join(pluginsDir, "probe");
        mkdirSync(manualDir, { recursive: true });
        writeFileSync(join(manualDir, "plugin.json"), JSON.stringify(fileManifest));
        writeFileSync(join(manualDir, "index.js"), modCode);

        // Normal start rejects plugin without executing setup()
        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          let startRejected = false;
          try {
            const s1 = await k1.start();
            startRejected = s1.failed.some((f) => f.id === "probe");
          } catch {
            startRejected = true;
          }
          expect(startRejected).toBe(true);
          expect(existsSync(setupLog)).toBe(false);
        } finally {
          await k1.shutdown();
        }

        // Offline disable -> start succeeds -> HTTP enable returns 422, enabled=false, setup never runs
        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          const s2 = await k2.start();
          expect(s2.failed).toEqual([]);
          const { token } = await k2.auth.setupAdmin({
            setupToken: k2.auth.setupToken,
            username: "admin",
            displayName: "Admin",
            password: "password123",
            orgName: "Primary",
          });
          const enRes = await k2.httpApp.request("/api/core/plugins/probe/enable", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
          expect(enRes.status).toBe(422);
          const body = (await enRes.json()) as {
            error?: string;
            plugin?: { enabled?: boolean; state?: string };
          };
          expect(body.plugin?.enabled).toBe(false);
          expect(body.plugin?.state).not.toBe("active");
          expect(existsSync(setupLog)).toBe(false);
          expect(k2.pluginManager.getPlugin("probe")?.enabled).toBe(false);
        } finally {
          await k2.shutdown();
        }

        // Restart still stays disabled (registered) without failing host startup
        const k3 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          const s3 = await k3.start();
          expect(s3.failed).toEqual([]);
          expect(k3.engine.getSnapshot("probe").state).toBe("registered");
          expect(existsSync(setupLog)).toBe(false);
        } finally {
          await k3.shutdown();
        }
      }

      // 3. P1 #5: Disabled standalone file plugins with <base>.plugin.json or <file>.plugin.json never import on start OR mcp
      for (const sidecarName of ["work.plugin.json", "work.js.plugin.json"] as const) {
        const sub = join(dir, `standalone-disabled-${sidecarName}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const throwFlag = join(sub, "throw");
        const loadedMark = join(sub, "loaded");
        mkdirSync(pluginsDir, { recursive: true });

        writeFileSync(join(pluginsDir, sidecarName), JSON.stringify(baseManifest));
        writeFileSync(
          join(pluginsDir, "work.js"),
          `import { existsSync, writeFileSync } from "node:fs";
if (existsSync(${JSON.stringify(throwFlag)})) {
  writeFileSync(${JSON.stringify(loadedMark)}, "loaded");
  throw new Error("top-level crash while disabled");
}
export default { manifest: ${JSON.stringify(baseManifest)}, setup() {} };\n`,
        );

        const kInit = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await kInit.start()).failed).toEqual([]);
        } finally {
          await kInit.shutdown();
        }

        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        writeFileSync(throwFlag, "1");

        const kDisabled = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await kDisabled.start()).failed).toEqual([]);
          expect(kDisabled.engine.getSnapshot("probe").state).toBe("registered");
          expect(existsSync(loadedMark)).toBe(false);
        } finally {
          await kDisabled.shutdown();
        }

        let mcpOut = "";
        const mcpCode = await runCli(["mcp", "--data-dir", dataDir], {
          input: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'),
              );
              c.close();
            },
          }),
          writeOut: (s) => {
            mcpOut += s;
          },
          writeErr: () => {},
        });
        expect(mcpCode).toBe(0);
        expect(mcpOut).toContain('"result"');
        expect(existsSync(loadedMark)).toBe(false);
      }

      // 4. P2 #2: Corrupt/invalid/null plugin.json on managed plugin with entry.server is consistently rejected across start, HTTP enable, and MCP
      for (const badContent of ["{", "{}", "null"] as const) {
        const sub = join(dir, `corrupt-managed-${badContent.replace(/[^a-z]/gi, "x")}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const setupLog = join(sub, "setup.log");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const m = {
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          entry: { server: "main.js" },
          provides: [],
          inject: { required: ["mcp"], optional: [] },
          permissions: ["mcp:register"],
          contributes: { mcpTools: ["corrupt_demo"] },
        };
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(
          join(src, "main.js"),
          `import { writeFileSync } from "node:fs";
export default {
  manifest: ${JSON.stringify(m)},
  async setup(ctx) {
    writeFileSync(${JSON.stringify(setupLog)}, "ran");
    await ctx.effect(() => ctx.service("mcp").register({
      name: "corrupt_demo",
      pluginId: "probe",
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
    }));
  }
};\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
        writeFileSync(join(pluginsDir, "probe/plugin.json"), badContent);

        // Normal start must NOT execute setup()
        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          const s1 = await k1.start();
          expect(s1.failed.some((f) => f.id === "probe")).toBe(true);
          expect(existsSync(setupLog)).toBe(false);
        } finally {
          await k1.shutdown();
        }

        // Disabled + HTTP enable must return 422 and NOT execute setup()
        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          const { token } = await k2.auth.setupAdmin({
            setupToken: k2.auth.setupToken,
            username: "admin",
            displayName: "Admin",
            password: "password123",
            orgName: "Primary",
          });
          const enRes = await k2.httpApp.request("/api/core/plugins/probe/enable", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
          expect(enRes.status).toBe(422);
          expect(existsSync(setupLog)).toBe(false);
        } finally {
          await k2.shutdown();
        }

        // Re-enable in DB and verify `agentx mcp` ALSO rejects corrupt plugin.json
        expect((await execCli(["plugin", "enable", "probe", "--data-dir", dataDir])).code).toBe(0);
        let mcpOut = "";
        const mcpCode = await runCli(["mcp", "--data-dir", dataDir], {
          input: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"corrupt_demo","arguments":{}}}\n',
                ),
              );
              c.close();
            },
          }),
          writeOut: (s) => {
            mcpOut += s;
          },
          writeErr: () => {},
        });
        expect(mcpCode).toBe(0);
        expect(mcpOut).not.toContain('"text":"MAIN"');
        expect(existsSync(setupLog)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R4 P1 #3-#6 & P2: avoids executing unrelated/disabled modules on install, checks joint moved metadata, supports minimal sidecars and package.json#agentx isolation, and validates final entry.server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r4-"));
    try {
      const makeMcpManifest = (id: string, version = "1.0.0") => ({
        id,
        name: id,
        version,
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      });
      const makeMcpCode = (
        manifest: Record<string, unknown>,
        opts: { logPath: string; label?: string; prefix?: string },
      ) => `import { writeFileSync as w, existsSync as e } from "node:fs";
${opts.prefix ?? ""}
export default {
  manifest: ${JSON.stringify(manifest)},
  async setup(ctx) {
    w(${JSON.stringify(opts.logPath)}, "setup");
    await ctx.effect(() => ctx.service("mcp").register({
      name: "demo",
      pluginId: ${JSON.stringify(manifest.id)},
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(opts.label ?? "MAIN")} }] }),
    }));
  }
};\n`;

      const callMcpDemo = async (dataDir: string) => {
        let out = "";
        const code = await runCli(["mcp", "--data-dir", dataDir], {
          input: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"demo","arguments":{}}}\n',
                ),
              );
              c.close();
            },
          }),
          writeOut: (s) => {
            out += s;
          },
          writeErr: () => {},
        });
        return { code, out };
      };

      // 1. P1 #3: Installing "probe" never executes unrelated disabled bare work.js or work/index.js (even with 30s sleep & stdout log)
      for (const variant of ["file", "dir", "file-delay", "dir-delay"] as const) {
        const sub = join(dir, `p1-3-${variant}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const logPath = join(sub, "setup.log");
        const triggerPath = join(sub, "trigger");
        const markPath = join(sub, "mark");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const probeM = makeMcpManifest("probe");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(probeM));
        writeFileSync(join(src, "index.js"), makeMcpCode(probeM, { logPath }));

        const otherM = makeMcpManifest("other");
        const extra = variant.endsWith("delay")
          ? "await Bun.sleep(30000);"
          : 'console.log("UNRELATED_STDOUT");';
        const prefix = `if (e(${JSON.stringify(triggerPath)})) { w(${JSON.stringify(markPath)}, "entered"); ${extra} }`;
        const otherCode = makeMcpCode(otherM, { logPath, prefix });
        if (variant.startsWith("file")) {
          writeFileSync(join(pluginsDir, "work.js"), otherCode);
        } else {
          mkdirSync(join(pluginsDir, "work"), { recursive: true });
          writeFileSync(join(pluginsDir, "work/index.js"), otherCode);
        }

        // Disable `other` in SQLite before ever importing work.js so module cache is guaranteed cold
        expect((await execCli(["plugin", "disable", "other", "--data-dir", dataDir])).code).toBe(0);
        writeFileSync(triggerPath, "1");

        const t0 = Date.now();
        const installRes = await execCli([
          "plugin",
          "install",
          src,
          "--data-dir",
          dataDir,
          "--json",
        ]);
        expect(Date.now() - t0).toBeLessThan(2000);
        expect(installRes.code).toBe(0);
        expect(existsSync(markPath)).toBe(false);
        expect(installRes.stdout).not.toContain("UNRELATED_STDOUT");
        const parsedJson = JSON.parse(installRes.stdout) as { id: string };
        expect(parsedJson.id).toBe("probe");

        // Confirm installed `probe` activates cleanly while `other` stays disabled
        rmSync(triggerPath, { force: true });
        const kAfter = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await kAfter.start()).failed).toEqual([]);
          expect(kAfter.engine.getSnapshot("probe").state).toBe("active");
        } finally {
          await kAfter.shutdown();
        }
      }

      // 2. P1 #4: Relocated managed dir with conflicting plugin.json(id=other) & .agentx-install.json(id=probe) blocks installing probe
      {
        const sub = join(dir, "p1-4-moved-conflict");
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const logPath = join(sub, "setup.log");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const probeM = makeMcpManifest("probe");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(probeM));
        writeFileSync(join(src, "index.js"), makeMcpCode(probeM, { logPath }));
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);

        const { renameSync } = await import("node:fs");
        renameSync(join(pluginsDir, "probe"), join(pluginsDir, "work"));
        writeFileSync(
          join(pluginsDir, "work/plugin.json"),
          JSON.stringify(makeMcpManifest("other")),
        );

        // Install must refuse due to .agentx-install.json still owning "probe"
        const dup = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(dup.code).toBe(1);
        expect(existsSync(join(pluginsDir, "probe"))).toBe(false);

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
        } finally {
          await k.shutdown();
        }
      }

      // 3. P1 #5: Minimal unmanaged MCP sidecar works in BOTH start & mcp, and isolates when disabled
      for (const sidecarName of ["work.plugin.json", "work.js.plugin.json"] as const) {
        const sub = join(dir, `p1-5-${sidecarName}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const logPath = join(sub, "setup.log");
        const triggerPath = join(sub, "trigger");
        const markPath = join(sub, "mark");
        mkdirSync(pluginsDir, { recursive: true });

        const probeM = makeMcpManifest("probe");
        const prefix = `if (e(${JSON.stringify(triggerPath)})) { w(${JSON.stringify(markPath)}, "entered"); throw new Error("offline"); }`;
        writeFileSync(join(pluginsDir, "work.js"), makeMcpCode(probeM, { logPath, prefix }));
        writeFileSync(
          join(pluginsDir, sidecarName),
          JSON.stringify({ id: "probe", contributes: { mcpTools: ["demo"] } }),
        );

        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(existsSync(logPath)).toBe(true);
        } finally {
          await k1.shutdown();
        }
        const mcp1 = await callMcpDemo(dataDir);
        expect(mcp1.code).toBe(0);
        expect(mcp1.out).toContain('"text":"MAIN"');

        // Disabled -> neither start nor mcp imports work.js
        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        writeFileSync(triggerPath, "1");
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          expect(existsSync(markPath)).toBe(false);
        } finally {
          await k2.shutdown();
        }
        const mcp2 = await callMcpDemo(dataDir);
        expect(mcp2.code).toBe(0);
        expect(existsSync(markPath)).toBe(false);
      }

      // 4. P1 #6: package.json#agentx disabled plugin never executes top-level code on start OR mcp
      for (const throwsTop of [false, true] as const) {
        const sub = join(dir, `p1-6-pkg-${throwsTop}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const workDir = join(pluginsDir, "work");
        const logPath = join(sub, "setup.log");
        const triggerPath = join(sub, "trigger");
        const markPath = join(sub, "mark");
        mkdirSync(workDir, { recursive: true });

        const otherM = makeMcpManifest("other");
        const extra = throwsTop ? 'throw new Error("offline");' : "";
        const prefix = `if (e(${JSON.stringify(triggerPath)})) { w(${JSON.stringify(markPath)}, "entered"); ${extra} }`;
        writeFileSync(join(workDir, "package.json"), JSON.stringify({ agentx: otherM }));
        writeFileSync(join(workDir, "index.js"), makeMcpCode(otherM, { logPath, prefix }));

        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(existsSync(logPath)).toBe(true);
        } finally {
          await k1.shutdown();
        }
        expect((await execCli(["plugin", "disable", "other", "--data-dir", dataDir])).code).toBe(0);
        writeFileSync(triggerPath, "1");

        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          expect(existsSync(markPath)).toBe(false);
        } finally {
          await k2.shutdown();
        }
        const mcp2 = await callMcpDemo(dataDir);
        expect(mcp2.code).toBe(0);
        expect(existsSync(markPath)).toBe(false);
        expect(mcp2.out).toContain("Unknown tool");
      }

      // 5. P2: Module-only --force update validates final entry.server & version/entry consistency, preserving v1 on error
      for (const mode of ["valid", "missing", "different", "declared-diff"] as const) {
        const sub = join(dir, `p2-entry-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const logPath = join(sub, "setup.log");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const v1 = makeMcpManifest("probe", "1.0.0");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(v1));
        writeFileSync(join(src, "index.js"), makeMcpCode(v1, { logPath, label: "V1" }));
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        const v2 = { ...makeMcpManifest("probe", "2.0.0"), entry: { server: "main.js" } };
        if (mode !== "declared-diff") {
          rmSync(join(src, "plugin.json"), { force: true });
        }
        writeFileSync(join(src, "index.js"), makeMcpCode(v2, { logPath, label: "INDEX" }));
        if (mode === "valid") {
          writeFileSync(join(src, "main.js"), makeMcpCode(v2, { logPath, label: "VALID" }));
        } else if (mode === "different") {
          writeFileSync(
            join(src, "main.js"),
            makeMcpCode(
              { ...makeMcpManifest("other", "2.0.0"), entry: { server: "main.js" } },
              { logPath, label: "DIFFERENT" },
            ),
          );
        }

        const upd = await execCli([
          "plugin",
          "install",
          src,
          "--force",
          "--data-dir",
          dataDir,
          "--json",
        ]);
        const meta = JSON.parse(
          readFileSync(join(pluginsDir, "probe/.agentx-install.json"), "utf8"),
        ) as { version: string };
        const mcpRes = await callMcpDemo(dataDir);

        if (mode === "valid") {
          expect(upd.code).toBe(0);
          expect(meta.version).toBe("2.0.0");
          expect(mcpRes.out).toContain('"text":"VALID"');
        } else {
          expect(upd.code).toBe(1);
          expect(meta.version).toBe("1.0.0");
          expect(mcpRes.out).toContain('"text":"V1"');
        }
        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("R5 P1 #1: static identity scanner catches all export forms, concat/spread/decoy without executing code, and ignores non-plugin helper files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r5-static-"));
    try {
      const m = {
        id: "probe",
        name: "Probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      };

      const modes = [
        "inline",
        "named",
        "common",
        "reexport",
        "concat",
        "spread",
        "decoy",
        "helper",
        "dir-named",
        "dir-concat",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const mark = join(sub, "mark");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const baseCode = `import { writeFileSync as w } from "node:fs";
export default {
  manifest: ${JSON.stringify(m)},
  setup() { w(${JSON.stringify(mark)}, "ran"); }
};\n`;
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(join(src, "index.js"), baseCode);

        const kind = mode.replace(/^dir-/, "");
        let existing = baseCode;
        if (kind === "named") {
          existing = `${baseCode.replace("export default", "const plugin =")}\nexport { plugin as default };\n`;
        } else if (kind === "common") {
          existing = baseCode
            .replace(
              'import { writeFileSync as w } from "node:fs";',
              'const { writeFileSync: w } = require("node:fs");',
            )
            .replace("export default", "module.exports =");
        } else if (kind === "reexport") {
          writeFileSync(join(sub, "actual.js"), baseCode);
          existing = 'export { default } from "../../actual.js";\n';
        } else if (kind === "concat") {
          existing = baseCode.replace('"id":"probe"', '"id":"pro" + "be"');
        } else if (kind === "spread") {
          existing = baseCode.replace('"id":"probe"', 'id:"other", ...{ id: "probe" }');
        } else if (kind === "decoy") {
          existing = `import { writeFileSync as w } from "node:fs";
const example = \`manifest: { id: "other" }\`;
const cfg = ${JSON.stringify(m)};
export default { manifest: cfg, setup() { w(${JSON.stringify(mark)}, "ran"); } };\n`;
        } else if (kind === "helper") {
          existing = "export default function helper() { return 123; }\n";
        }

        if (mode.startsWith("dir-")) {
          mkdirSync(join(pluginsDir, "work"), { recursive: true });
          writeFileSync(join(pluginsDir, "work/index.js"), existing);
        } else {
          writeFileSync(join(pluginsDir, "work.js"), existing);
        }

        const res = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        const rc = res.code;

        // Zero execution of existing plugin during install
        expect(existsSync(mark)).toBe(false);

        if (mode === "helper") {
          expect(rc).toBe(0);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(true);
        } else {
          expect(rc).toBe(1);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(false);
        }

        // Host must start cleanly after install (or rejected install)
        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R5 P1 #2: online enable of minimal-hint lazy plugins promotes real manifest for permissions, required deps, configJsonSchema, and SQLite version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r5-p1-2-"));
    try {
      // 1. Minimal sidecar / dir plugin.json / dir package.json#agentx with MCP + assertPermission + configJsonSchema
      for (const mode of ["sidecar", "dir", "pkg"] as const) {
        const sub = join(dir, `mcp-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const mark = join(sub, "mark");
        const log = join(sub, "setup.log");
        mkdirSync(pluginsDir, { recursive: true });

        const realManifest = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: ["mcp"], optional: [] },
          permissions: ["mcp:register"],
          contributes: { mcpTools: ["demo"] },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
        };
        const hint = { id: "probe", contributes: { mcpTools: ["demo"] } };
        const code = [
          'import { writeFileSync as w } from "node:fs";',
          `w(${JSON.stringify(mark)}, "imported");`,
          `export default { manifest: ${JSON.stringify(realManifest)}, async setup(ctx) {`,
          '  ctx.assertPermission("mcp:register");',
          `  w(${JSON.stringify(log)}, JSON.stringify({ version: ctx.manifest.version, required: ctx.manifest.inject.required }));`,
          '  await ctx.effect(() => ctx.service("mcp").register({ name: "demo", pluginId: "probe", description: "demo", inputJsonSchema: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }) }));',
          "} };",
        ].join("\n");

        if (mode === "sidecar") {
          writeFileSync(join(pluginsDir, "work.js"), code);
          writeFileSync(join(pluginsDir, "work.plugin.json"), JSON.stringify(hint));
        } else {
          const workDir = join(pluginsDir, "work");
          mkdirSync(workDir, { recursive: true });
          writeFileSync(join(workDir, "index.js"), code);
          if (mode === "dir") {
            writeFileSync(join(workDir, "plugin.json"), JSON.stringify(hint));
          } else {
            writeFileSync(join(workDir, "package.json"), JSON.stringify({ agentx: hint }));
          }
        }

        // First boot (enabled) -> works & persists version 1.0.0
        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(true);
        } finally {
          await k1.shutdown();
        }
        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        rmSync(mark, { force: true });
        rmSync(log, { force: true });

        // Second boot (disabled) -> NO pre-import; online enable promotes real manifest & activates!
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          expect(existsSync(mark)).toBe(false);
          expect(existsSync(log)).toBe(false);

          const info = await k2.pluginManager.enablePlugin("probe");
          expect(info.state).toBe("active");
          expect(info.enabled).toBe(true);
          expect(info.version).toBe("1.0.0");
          expect(info.permissions).toContain("mcp:register");
          expect(info.inject.required).toEqual(["mcp"]);
          expect(existsSync(log)).toBe(true);
          expect(JSON.parse(readFileSync(log, "utf8"))).toEqual({
            version: "1.0.0",
            required: ["mcp"],
          });
          expect(k2.mcp.get("demo")).toBeDefined();

          // Real configJsonSchema enforced after promotion
          expect(() =>
            k2.pluginManager.setConfig("probe", "global", "", { retries: -1 }),
          ).toThrow();
        } finally {
          await k2.shutdown();
        }

        const db = new Database(dbPath);
        try {
          const row = db.query("SELECT version, enabled FROM plugins WHERE id = 'probe'").get() as {
            version: string;
            enabled: number;
          } | null;
          expect(row).toEqual({ version: "1.0.0", enabled: 1 });
        } finally {
          db.close();
        }
      }

      // 2. Minimal sidecar with missing required dependency (hint-off): MUST fail with 422 before setup(),
      //    keep enabled=0, preserve version=1.0.0, and reject invalid config PUT!
      {
        const sub = join(dir, "hint-off");
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const mark = join(sub, "mark");
        const log = join(sub, "setup.log");
        mkdirSync(pluginsDir, { recursive: true });

        const providerM = {
          id: "provider",
          name: "provider",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: ["svc"],
          inject: { required: [], optional: [] },
          permissions: [],
        };
        const probeM = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: ["svc"], optional: [] },
          permissions: [],
          contributes: { mcpTools: ["demo"] },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
        };
        writeFileSync(
          join(pluginsDir, "provider.js"),
          `export default { manifest: ${JSON.stringify(providerM)}, setup(ctx) { ctx.provide("svc", 42); } };\n`,
        );
        writeFileSync(join(pluginsDir, "provider.plugin.json"), JSON.stringify(providerM));
        writeFileSync(
          join(pluginsDir, "work.js"),
          [
            'import { writeFileSync as w } from "node:fs";',
            `w(${JSON.stringify(mark)}, "imported");`,
            `export default { manifest: ${JSON.stringify(probeM)}, setup(ctx) { w(${JSON.stringify(log)}, JSON.stringify({ version: ctx.manifest.version, required: ctx.manifest.inject.required })); } };`,
          ].join("\n"),
        );
        writeFileSync(
          join(pluginsDir, "work.plugin.json"),
          JSON.stringify({ id: "probe", contributes: { mcpTools: ["demo"] } }),
        );

        // Initial launch: both enabled
        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(JSON.parse(readFileSync(log, "utf8"))).toEqual({
            version: "1.0.0",
            required: ["svc"],
          });
        } finally {
          await k1.shutdown();
        }

        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        expect((await execCli(["plugin", "disable", "provider", "--data-dir", dataDir])).code).toBe(
          0,
        );
        rmSync(mark, { force: true });
        rmSync(log, { force: true });

        // Restart disabled -> pre-import false, enable MUST fail without running setup(), config MUST reject -1
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          expect(existsSync(mark)).toBe(false);
          expect(existsSync(log)).toBe(false);

          await expect(k2.pluginManager.enablePlugin("probe")).rejects.toThrow(/svc/);
          expect(existsSync(log)).toBe(false);
          expect(k2.engine.getSnapshot("probe").state).toBe("failed");
          expect(k2.engine.getSnapshot("probe").version).toBe("1.0.0");

          expect(() =>
            k2.pluginManager.setConfig("probe", "global", "", { retries: -1 }),
          ).toThrow();
        } finally {
          await k2.shutdown();
        }

        const db = new Database(dbPath);
        try {
          const row = db.query("SELECT version, enabled FROM plugins WHERE id = 'probe'").get() as {
            version: string;
            enabled: number;
          } | null;
          expect(row).toEqual({ version: "1.0.0", enabled: 0 });
          const cfgRows = db
            .query("SELECT config_json FROM plugin_configs WHERE plugin_id = 'probe'")
            .all();
          expect(cfgRows).toEqual([]);
        } finally {
          db.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R5 P1 #3 & P2: package.json#agentx validates conflicts on install/--force, supports managed minimal hints in MCP, and dispatches out-of-process plugins in MCP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r5-p1-3-"));
    try {
      const callMcpTool = async (
        dataDir: string,
        toolName: string,
        args: Record<string, unknown>,
      ) => {
        const input = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: toolName, arguments: args },
                })}\n`,
              ),
            );
            controller.close();
          },
        });
        let out = "";
        const code = await runCli(["mcp", "--data-dir", dataDir], {
          input,
          writeOut: (s) => {
            out += s;
          },
          writeErr: () => {},
        });
        return { code, out };
      };

      const makeManifest = (version = "1.0.0") => ({
        id: "probe",
        name: "probe",
        version,
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      });

      const makeCode = (m: ReturnType<typeof makeManifest>, text: string, logPath: string) =>
        [
          'import { writeFileSync as w } from "node:fs";',
          `export default { manifest: ${JSON.stringify(m)}, async setup(ctx) {`,
          `  w(${JSON.stringify(logPath)}, ${JSON.stringify(text)});`,
          `  await ctx.effect(() => ctx.service("mcp").register({ name: "demo", pluginId: "probe", description: "demo", inputJsonSchema: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(text)} }] }) }));`,
          "} };",
        ].join("\n");

      // 1. Managed minimal package.json#agentx hint (fresh install & --force upgrade) works in host + MCP
      for (const mode of ["hint", "hint-force"] as const) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const log = join(sub, "setup.log");
        mkdirSync(src, { recursive: true });
        mkdirSync(pluginsDir, { recursive: true });

        const m1 = makeManifest("1.0.0");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m1));
        writeFileSync(join(src, "index.js"), makeCode(m1, "MAIN", log));

        if (mode === "hint-force") {
          expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
          const m2 = makeManifest("2.0.0");
          writeFileSync(join(src, "index.js"), makeCode(m2, "MAIN", log));
        }

        rmSync(join(src, "plugin.json"));
        writeFileSync(
          join(src, "package.json"),
          JSON.stringify({
            name: "probe",
            version: "1.0.0",
            agentx: { id: "probe", contributes: { mcpTools: ["demo"] } },
          }),
        );

        const res = await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir]);
        expect(res.code).toBe(0);

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
          expect(k.mcp.get("demo")).toBeDefined();
        } finally {
          await k.shutdown();
        }

        const mcp = await callMcpTool(dataDir, "demo", {});
        expect(mcp.code).toBe(0);
        expect(mcp.out).toContain('"text":"MAIN"');
      }

      // 2. Conflicting package.json#agentx (wrong-id, wrong-version) MUST fail --force upgrade & preserve v1
      for (const bad of ["wrong-id", "wrong-version"] as const) {
        const sub = join(dir, bad);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const log = join(sub, "setup.log");
        mkdirSync(src, { recursive: true });
        mkdirSync(pluginsDir, { recursive: true });

        const m1 = makeManifest("1.0.0");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m1));
        writeFileSync(join(src, "index.js"), makeCode(m1, "MAIN", log));
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        const m2 = makeManifest("2.0.0");
        rmSync(join(src, "plugin.json"));
        writeFileSync(join(src, "index.js"), makeCode(m2, "V2", log));
        const badAgentx = bad === "wrong-id" ? { ...m2, id: "other" } : { ...m2, version: "3.0.0" };
        writeFileSync(
          join(src, "package.json"),
          JSON.stringify({ name: "probe", version: "2.0.0", agentx: badAgentx }),
        );

        const upgradeRes = await execCli([
          "plugin",
          "install",
          src,
          "--force",
          "--data-dir",
          dataDir,
        ]);
        expect(upgradeRes.code).toBe(1);

        const db = new Database(dbPath);
        try {
          const row = db.query("SELECT version FROM plugins WHERE id = 'probe'").get() as {
            version: string;
          } | null;
          expect(row?.version).toBe("1.0.0");
        } finally {
          db.close();
        }
        const installMeta = JSON.parse(
          readFileSync(join(pluginsDir, "probe/.agentx-install.json"), "utf8"),
        ) as { version: string };
        expect(installMeta.version).toBe("1.0.0");

        const mcp = await callMcpTool(dataDir, "demo", {});
        expect(mcp.code).toBe(0);
        expect(mcp.out).toContain('"text":"MAIN"');
        expect(mcp.out).not.toContain('"text":"V2"');
      }

      // 3. P2: Out-of-process Python plugin declared via package.json#agentx works in BOTH host and agentx mcp
      {
        const sub = join(dir, "py-pkg");
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const workDir = join(pluginsDir, "work");
        mkdirSync(workDir, { recursive: true });

        const pyManifest = JSON.parse(
          readFileSync(join(EXAMPLE_PY_DIR, "plugin.json"), "utf8"),
        ) as Record<string, unknown>;
        writeFileSync(join(workDir, "package.json"), JSON.stringify({ agentx: pyManifest }));
        writeFileSync(
          join(workDir, "plugin.py"),
          readFileSync(join(EXAMPLE_PY_DIR, "plugin.py"), "utf8"),
        );

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
          const res = await k.httpApp.request("/api/plugins/example-python-hello/health");
          expect(res.status).toBe(200);
        } finally {
          await k.shutdown();
        }

        const mcp = await callMcpTool(dataDir, "py_echo", { text: "test" });
        expect(mcp.code).toBe(0);
        expect(mcp.out).toContain("test");
        expect(mcp.out).not.toContain("Unknown tool");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R6 P1 #1: static identity scanner fails closed on factory calls, logical/paren expressions, aliased mutations, CJS parts, and TS export = while allowing helper files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r6-scan-"));
    try {
      const m = {
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      };

      const modes = [
        "inline",
        "factory",
        "manifest-or",
        "alias",
        "cjs-parts",
        "dir-factory",
        "control-helper",
        "ts-export",
        "paren",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const mark = join(sub, "mark");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const baseCode = `import { writeFileSync as w } from "node:fs";
export default { manifest: ${JSON.stringify(m)}, setup() { w(${JSON.stringify(mark)}, "ran"); } };\n`;
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(join(src, "index.js"), baseCode);

        const kind = mode.replace(/^dir-/, "");
        let existing = baseCode;
        if (kind === "factory") {
          existing = `import { writeFileSync as w } from "node:fs";
function make(options) { return { manifest: ${JSON.stringify(m)}, ...options }; }
export default make({ setup() { w(${JSON.stringify(mark)}, "ran"); } });\n`;
        } else if (kind === "manifest-or") {
          existing = baseCode.replace(
            `manifest: ${JSON.stringify(m)}`,
            `manifest: { id: "other" } && ${JSON.stringify(m)}`,
          );
        } else if (kind === "alias") {
          existing = `${baseCode
            .replace("export default", "const plugin =")
            .replace(
              '"id":"probe"',
              '"id":"other"',
            )}\nconst ref = plugin.manifest; ref.id = "probe"; export default plugin;\n`;
        } else if (kind === "cjs-parts") {
          existing = `${baseCode
            .replace(
              'import { writeFileSync as w } from "node:fs";',
              'const { writeFileSync: w } = require("node:fs");',
            )
            .replace(
              "export default",
              "const plugin =",
            )}\nexports.manifest = plugin.manifest; exports.setup = plugin.setup;\n`;
        } else if (kind === "control-helper") {
          existing = "export default function helper() { return 1; }\n";
        } else if (kind === "ts-export") {
          existing = baseCode
            .replace(
              'import { writeFileSync as w } from "node:fs";',
              'const { writeFileSync: w } = require("node:fs");',
            )
            .replace("export default", "export =");
        } else if (kind === "paren") {
          existing = `import { writeFileSync as w } from "node:fs";
export default ({} && { manifest: ${JSON.stringify(m)}, setup() { w(${JSON.stringify(mark)}, "ran"); } });\n`;
        }

        if (mode.startsWith("dir-")) {
          mkdirSync(join(pluginsDir, "work"), { recursive: true });
          writeFileSync(join(pluginsDir, "work/index.js"), existing);
        } else {
          writeFileSync(join(pluginsDir, kind === "ts-export" ? "work.ts" : "work.js"), existing);
        }

        const res = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(existsSync(mark)).toBe(false);

        if (mode === "control-helper") {
          expect(res.code).toBe(0);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(true);
        } else {
          expect(res.code).toBe(1);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(false);
        }

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R6 P1 #2 & P1 #4: protects package.json#agentx ownership conflicts on remove/--force and enforces hint version & entry.server consistency across install, host, and MCP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r6-pkg-"));
    try {
      const callMcpDemo = async (dataDir: string) => {
        const input = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: "demo", arguments: {} },
                })}\n`,
              ),
            );
            controller.close();
          },
        });
        let out = "";
        const code = await runCli(["mcp", "--data-dir", dataDir], {
          input,
          writeOut: (s) => {
            out += s;
          },
          writeErr: () => {},
        });
        return { code, out };
      };

      const baseManifest = (extra: Record<string, unknown> = {}) => ({
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
        ...extra,
      });

      const makeCode = (m: Record<string, unknown>, label: string, logPath: string) =>
        [
          'import { writeFileSync as w } from "node:fs";',
          `export default { manifest: ${JSON.stringify(m)}, async setup(ctx) {`,
          `  w(${JSON.stringify(logPath)}, ${JSON.stringify(label)});`,
          `  await ctx.effect(() => ctx.service("mcp").register({ name: "demo", pluginId: "probe", description: "demo", inputJsonSchema: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(label)} }] }) }));`,
          "} };",
        ].join("\n");

      // 1. P1 #2: conflicting/corrupt package.json#agentx blocks remove & --force, preserving notes, dir & SQLite row
      for (const mode of ["remove", "force", "corrupt-remove", "corrupt-force"] as const) {
        const sub = join(dir, `own-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const dest = join(pluginsDir, "probe");
        const src = join(sub, "src");
        const log = join(sub, "log");
        mkdirSync(src, { recursive: true });
        mkdirSync(pluginsDir, { recursive: true });

        const m = baseManifest();
        writeFileSync(join(src, "index.js"), makeCode(m, "MAIN", log));
        writeFileSync(
          join(src, "package.json"),
          JSON.stringify({ agentx: { id: "probe", contributes: { mcpTools: ["demo"] } } }),
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        const notes = join(dest, "notes");
        writeFileSync(notes, "manual");
        writeFileSync(
          join(dest, "package.json"),
          JSON.stringify({
            agentx: mode.startsWith("corrupt") ? null : { ...m, id: "other" },
          }),
        );
        writeFileSync(join(dest, "index.js"), makeCode({ ...m, id: "other" }, "OTHER", log));

        const res = mode.endsWith("remove")
          ? await execCli(["plugin", "remove", "probe", "--data-dir", dataDir])
          : await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir]);
        expect(res.code).toBe(1);
        expect(existsSync(notes)).toBe(true);
        expect(existsSync(dest)).toBe(true);

        const db = new Database(dbPath);
        try {
          const row = db.query("SELECT id FROM plugins WHERE id = 'probe'").get() as {
            id: string;
          } | null;
          expect(row).toEqual({ id: "probe" });
        } finally {
          db.close();
        }
      }

      // 2. P1 #4: hint entry.server & version validation on --force upgrade
      for (const mode of ["mcp-ok", "mcp-switch", "ver"] as const) {
        const sub = join(dir, `up-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const dest = join(pluginsDir, "probe");
        const src = join(sub, "src");
        const log = join(sub, "log");
        mkdirSync(src, { recursive: true });
        mkdirSync(pluginsDir, { recursive: true });

        const m1 = baseManifest({ version: "1.0.0" });
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m1));
        writeFileSync(join(src, "index.js"), makeCode(m1, "V1", log));
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        rmSync(join(src, "plugin.json"));
        const hint: Record<string, unknown> = { id: "probe", contributes: { mcpTools: ["demo"] } };
        if (mode === "ver") {
          const m2 = baseManifest({ version: "2.0.0" });
          writeFileSync(join(src, "index.js"), makeCode(m2, "V2", log));
          hint.version = "3.0.0";
        } else if (mode === "mcp-ok") {
          const m2 = baseManifest({ version: "2.0.0", entry: { server: "main.js" } });
          hint.entry = { server: "main.js" };
          writeFileSync(join(src, "main.js"), makeCode(m2, "MAIN", log));
          writeFileSync(join(src, "index.js"), makeCode(m2, "INDEX", log));
        } else {
          // mcp-switch: hint says main.js, modules say index.js
          const m2 = baseManifest({ version: "2.0.0", entry: { server: "index.js" } });
          hint.entry = { server: "main.js" };
          writeFileSync(join(src, "main.js"), makeCode(m2, "MAIN", log));
          writeFileSync(join(src, "index.js"), makeCode(m2, "INDEX", log));
        }
        writeFileSync(join(src, "package.json"), JSON.stringify({ agentx: hint }));

        const upRes = await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir]);
        const db = new Database(dbPath);
        const dbVer = (
          db.query("SELECT version FROM plugins WHERE id = 'probe'").get() as {
            version: string;
          } | null
        )?.version;
        db.close();
        const diskVer = (
          JSON.parse(readFileSync(join(dest, ".agentx-install.json"), "utf8")) as {
            version: string;
          }
        ).version;

        if (mode === "mcp-ok") {
          expect(upRes.code).toBe(0);
          expect(dbVer).toBe("2.0.0");
          expect(diskVer).toBe("2.0.0");
          rmSync(log, { force: true });
          const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
          try {
            expect((await k.start()).failed).toEqual([]);
            expect(readFileSync(log, "utf8")).toBe("MAIN");
          } finally {
            await k.shutdown();
          }
          rmSync(log, { force: true });
          const mcp = await callMcpDemo(dataDir);
          expect(mcp.code).toBe(0);
          expect(readFileSync(log, "utf8")).toBe("MAIN");
          expect(mcp.out).toContain('"text":"MAIN"');
        } else {
          expect(upRes.code).toBe(1);
          expect(dbVer).toBe("1.0.0");
          expect(diskVer).toBe("1.0.0");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R6 P1 #3 & P2 #2: disabled minimal-hint provider preserves persisted provides for host restart and loadLocalDirectoryPlugins() keeps lazy activation", async () => {
    const { loadLocalDirectoryPlugins } = await import("../src/builtins.ts");
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r6-topo-"));
    try {
      // 1. P1 #3: disabling a minimal-hint provider (sidecar / dir plugin.json / dir package.json#agentx)
      //    must NOT crash host restart; unrelated plugins start, consumer fails cleanly without setup().
      for (const mode of ["full", "hint", "dir", "pkg"] as const) {
        const sub = join(dir, `prov-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const log = join(sub, "consumer.log");
        mkdirSync(pluginsDir, { recursive: true });

        const providerM = {
          id: "provider",
          name: "provider",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: ["svc"],
          inject: { required: [], optional: [] },
          permissions: [],
          contributes: { mcpTools: ["demo"] },
        };
        const consumerM = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: ["svc"], optional: [] },
          permissions: [],
          contributes: { mcpTools: ["demo"] },
        };
        const providerCode = `export default { manifest: ${JSON.stringify(providerM)}, setup(ctx) { ctx.provide("svc", 42); } };\n`;
        const consumerCode = `import { writeFileSync as w } from "node:fs"; export default { manifest: ${JSON.stringify(consumerM)}, setup(ctx) { w(${JSON.stringify(log)}, ctx.manifest.version); } };\n`;
        const provHint = { id: "provider", contributes: { mcpTools: ["demo"] } };
        const consHint = { id: "probe", contributes: { mcpTools: ["demo"] } };

        writeFileSync(join(pluginsDir, "work.js"), consumerCode);
        writeFileSync(
          join(pluginsDir, "work.plugin.json"),
          JSON.stringify(mode === "full" ? consumerM : consHint),
        );
        if (mode === "dir" || mode === "pkg") {
          const provDir = join(pluginsDir, "provider");
          mkdirSync(provDir, { recursive: true });
          writeFileSync(join(provDir, "index.js"), providerCode);
          if (mode === "dir") {
            writeFileSync(join(provDir, "plugin.json"), JSON.stringify(provHint));
          } else {
            writeFileSync(join(provDir, "package.json"), JSON.stringify({ agentx: provHint }));
          }
        } else {
          writeFileSync(join(pluginsDir, "provider.js"), providerCode);
          writeFileSync(
            join(pluginsDir, "provider.plugin.json"),
            JSON.stringify(mode === "full" ? providerM : provHint),
          );
        }

        // First boot (both enabled) -> consumer runs & persists provider.provides = ["svc"]
        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(true);
        } finally {
          await k1.shutdown();
        }

        expect((await execCli(["plugin", "disable", "provider", "--data-dir", dataDir])).code).toBe(
          0,
        );
        rmSync(log, { force: true });

        // Restart: host MUST NOT throw; consumer fails cleanly without running setup()
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          const res = await k2.start();
          expect(res.failed.map((f) => f.id)).toContain("probe");
          expect(existsSync(log)).toBe(false);
          expect(k2.engine.getSnapshot("provider").state).toBe("registered");
          // Re-enabling provider online and then probe recovers cleanly
          await k2.pluginManager.enablePlugin("provider");
          await k2.pluginManager.enablePlugin("probe");
          expect(existsSync(log)).toBe(true);
        } finally {
          await k2.shutdown();
        }
      }

      // 2. P2 #2: loadLocalDirectoryPlugins() compat API preserves lazy activation and explicit replacement
      for (const replace of [false, true] as const) {
        const sub = join(dir, `compat-${replace}`);
        const mark = join(sub, "imported");
        mkdirSync(sub, { recursive: true });
        const m = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process" as const,
          provides: ["svc"],
          inject: { required: [] as string[], optional: [] as string[] },
          permissions: [] as [],
        };
        writeFileSync(join(sub, "work.plugin.json"), JSON.stringify(m));
        writeFileSync(
          join(sub, "work.js"),
          `import { writeFileSync as w } from "node:fs"; w(${JSON.stringify(mark)}, "1"); export default { manifest: ${JSON.stringify(m)}, setup(ctx) { ctx.provide("svc", "v1"); } };\n`,
        );

        const [plugin] = await loadLocalDirectoryPlugins(sub, { disabledIds: new Set(["probe"]) });
        expect(plugin).toBeDefined();
        expect(existsSync(mark)).toBe(false);

        const kCompat = createKernel({ dbPath: ":memory:" });
        const engine = kCompat.engine;
        try {
          if (!plugin) throw new Error("expected loaded plugin");
          engine.register(plugin);
          if (replace) {
            await engine.reloadPlugin("probe", {
              manifest: { ...m, version: "2.0.0" },
              setup(ctx) {
                ctx.provide("svc", "v2");
              },
            });
            expect(existsSync(mark)).toBe(false);
            expect(engine.getSnapshot("probe").version).toBe("2.0.0");
            expect(engine.services.get("svc")).toBe("v2");
          } else {
            await engine.startPlugin("probe");
            expect(existsSync(mark)).toBe(true);
            expect(engine.getSnapshot("probe").state).toBe("active");
            expect(engine.services.get("svc")).toBe("v1");
          }
        } finally {
          await kCompat.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R7 P1 #1 & P2 #1: AST static scanner catches static class manifests, unicode/hex escapes, nested/bracket CJS exports, and compound ID mutation without flagging === comparisons", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r7-ast-"));
    try {
      const m = {
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      };

      const modes = [
        "class",
        "dir-class",
        "unicode",
        "hex",
        "nested",
        "bracket",
        "compound",
        "unrelated",
        "equal",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const log = join(sub, "log");
        const mark = join(sub, "mark");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const baseCode = `import { writeFileSync as w } from "node:fs";
export default {
  manifest: ${JSON.stringify(m)},
  async setup(ctx) {
    w(${JSON.stringify(log)}, "ok");
    await ctx.effect(() => ctx.service("mcp").register({
      name: "demo",
      pluginId: "probe",
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
    }));
  }
};\n`;
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(join(src, "index.js"), baseCode);

        const kind = mode.replace(/^dir-/, "");
        let existing = baseCode.replaceAll(JSON.stringify(log), JSON.stringify(mark));
        if (kind === "class") {
          existing = `import { writeFileSync as w } from "node:fs";
export default class Plugin {
  static manifest = ${JSON.stringify(m)};
  static async setup(ctx) {
    w(${JSON.stringify(mark)}, "ok");
    await ctx.effect(() => ctx.service("mcp").register({
      name: "demo",
      pluginId: "probe",
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
    }));
  }
}\n`;
        } else if (kind === "unicode") {
          existing = existing.replace('"id":"probe"', '"id":"pr\\u006fbe"');
        } else if (kind === "hex") {
          existing = existing.replace('"id":"probe"', '"id":"pr\\x6fbe"');
        } else if (kind === "nested") {
          existing = existing
            .replace(
              'import { writeFileSync as w } from "node:fs";',
              'const { writeFileSync: w } = require("node:fs");',
            )
            .replace("export default", "if (true) { module.exports =");
          existing += "}\n";
        } else if (kind === "bracket") {
          existing = existing
            .replace(
              'import { writeFileSync as w } from "node:fs";',
              'const { writeFileSync: w } = require("node:fs");',
            )
            .replace("export default", 'module["exports"] =');
        } else if (kind === "compound") {
          existing = `${existing
            .replace("export default", "const plugin =")
            .replace(
              '"id":"probe"',
              '"id":"pro"',
            )}\nplugin.manifest.id += "be";\nexport default plugin;\n`;
        } else if (kind === "unrelated" || kind === "equal") {
          existing = existing.replaceAll('"probe"', '"other"').replaceAll('"demo"', '"otherdemo"');
          if (kind === "equal") {
            existing = existing.replace(
              "async setup(ctx) {",
              'async setup(ctx) { const ok = ctx.manifest.id === "other"; void ok;',
            );
          }
        }

        if (mode.startsWith("dir-")) {
          mkdirSync(join(pluginsDir, "work"), { recursive: true });
          writeFileSync(join(pluginsDir, "work/index.js"), existing);
        } else {
          writeFileSync(join(pluginsDir, "work.js"), existing);
        }

        const res = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(existsSync(mark)).toBe(false);
        if (mode === "unrelated" || mode === "equal") {
          expect(res.code).toBe(0);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(true);
        } else {
          expect(res.code).toBe(1);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(false);
        }

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R7 P1 #2-#4 & P2 #3: rejects truncated package.json on remove/--force, validates dual plugin.json + package.json#agentx on install, validates hint entry.web on install/--force, and preserves hint web entry after lazy enable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r7-decl-web-"));
    try {
      const baseManifest = {
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: [] as string[], optional: [] as string[] },
        permissions: [] as string[],
        contributes: { mcpTools: ["demo"] },
      };

      // 1. P1 #2: Truncated/malformed package.json blocks remove and --force, preserving notes, dir, and SQLite row
      for (const action of ["remove", "force"] as const) {
        const sub = join(dir, `truncated-${action}`);
        const dataDir = join(sub, "data");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        mkdirSync(src, { recursive: true });
        writeFileSync(
          join(src, "package.json"),
          JSON.stringify({ agentx: { id: "probe", contributes: { mcpTools: ["demo"] } } }),
        );
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(baseManifest)}, setup() {} };\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        const dest = join(pluginsDir, "probe");
        const notes = join(dest, "notes");
        writeFileSync(notes, "manual");
        writeFileSync(join(dest, "package.json"), '{"agentx":{"id":"other",');
        writeFileSync(
          join(dest, "index.js"),
          `export default { manifest: ${JSON.stringify({ ...baseManifest, id: "other" })}, setup() {} };\n`,
        );

        const res =
          action === "remove"
            ? await execCli(["plugin", "remove", "probe", "--data-dir", dataDir])
            : await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir]);
        expect(res.code).toBe(1);
        expect(existsSync(notes)).toBe(true);
        expect(existsSync(dest)).toBe(true);
        const listRes = await execCli(["plugin", "list", "--data-dir", dataDir, "--json"]);
        expect(listRes.code).toBe(0);
        expect(listRes.stdout).toContain('"probe"');
      }

      // 2. P1 #3: Dual plugin.json + package.json#agentx validated jointly during install/--force
      for (const mode of ["ok", "conflict", "null"] as const) {
        const sub = join(dir, `dual-${mode}`);
        const dataDir = join(sub, "data");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        mkdirSync(src, { recursive: true });
        writeFileSync(join(src, "plugin.json"), JSON.stringify(baseManifest));
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(baseManifest)}, setup() {} };\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        const dest = join(pluginsDir, "probe");
        const notes = join(dest, "notes");
        writeFileSync(notes, "preserve");

        const v2 = { ...baseManifest, version: "2.0.0" };
        writeFileSync(join(src, "plugin.json"), JSON.stringify(v2));
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(v2)}, setup() {} };\n`,
        );
        writeFileSync(
          join(src, "package.json"),
          JSON.stringify({
            agentx: mode === "null" ? null : { ...v2, id: mode === "conflict" ? "other" : "probe" },
          }),
        );

        const upg = await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir]);
        const meta = JSON.parse(readFileSync(join(dest, ".agentx-install.json"), "utf8")) as {
          version: string;
        };
        if (mode === "ok") {
          expect(upg.code).toBe(0);
          expect(existsSync(notes)).toBe(false);
          expect(meta.version).toBe("2.0.0");
        } else {
          expect(upg.code).toBe(1);
          expect(existsSync(notes)).toBe(true);
          expect(meta.version).toBe("1.0.0");
        }

        // Subsequent fixed upgrade and remove must succeed cleanly
        rmSync(join(src, "package.json"), { force: true });
        expect(
          (await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir])).code,
        ).toBe(0);
        expect((await execCli(["plugin", "remove", "probe", "--data-dir", dataDir])).code).toBe(0);
      }

      // 3. P1 #4: Minimal hint entry.web validated on fresh install & --force (missing file, wrong ext)
      {
        const sub = join(dir, "web-fresh-absent");
        const dataDir = join(sub, "data");
        const src = join(sub, "src");
        mkdirSync(src, { recursive: true });
        writeFileSync(
          join(src, "package.json"),
          JSON.stringify({
            agentx: { id: "probe", contributes: { mcpTools: ["demo"] }, entry: { web: "web.js" } },
          }),
        );
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(baseManifest)}, setup() {} };\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(1);
      }
      for (const mode of ["ok", "missing", "wrong-ext", "explicit-missing"] as const) {
        const sub = join(dir, `webup-${mode}`);
        const dataDir = join(sub, "data");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        mkdirSync(src, { recursive: true });

        const hint: Record<string, unknown> = {
          id: "probe",
          contributes: { mcpTools: ["demo"] },
          entry: { web: "web.js" },
        };
        writeFileSync(join(src, "package.json"), JSON.stringify({ agentx: hint }));
        writeFileSync(join(src, "web.js"), "export const v = 1;\n");
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(baseManifest)}, setup() {} };\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        const v2: Record<string, unknown> = { ...baseManifest, version: "2.0.0" };
        if (mode !== "ok") rmSync(join(src, "web.js"), { force: true });
        if (mode === "wrong-ext") {
          hint.entry = { web: "app.txt" };
          writeFileSync(join(src, "app.txt"), "export const v = 2;\n");
        }
        if (mode === "explicit-missing") {
          v2.entry = { web: "web.js" };
        }
        writeFileSync(join(src, "package.json"), JSON.stringify({ agentx: hint }));
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(v2)}, setup() {} };\n`,
        );

        const upg = await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir]);
        const dest = join(pluginsDir, "probe");
        const meta = JSON.parse(readFileSync(join(dest, ".agentx-install.json"), "utf8")) as {
          version: string;
        };
        if (mode === "ok") {
          expect(upg.code).toBe(0);
          expect(meta.version).toBe("2.0.0");
          expect(existsSync(join(dest, "web.js"))).toBe(true);
        } else {
          expect(upg.code).toBe(1);
          expect(meta.version).toBe("1.0.0");
          expect(existsSync(join(dest, "web.js"))).toBe(true);
        }
      }

      // 4. P2 #3: Hint-only entry.web stays available after disabled boot -> online enable -> restart
      for (const mode of ["both", "pkg", "dir", "managed"] as const) {
        const sub = join(dir, `web-enable-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const target = mode === "managed" ? join(sub, "src") : join(pluginsDir, "work");
        mkdirSync(target, { recursive: true });

        const m = mode === "both" ? { ...baseManifest, entry: { web: "web.js" } } : baseManifest;
        const hint = {
          id: "probe",
          contributes: { mcpTools: ["demo"] },
          entry: { web: "web.js" },
        };
        writeFileSync(
          join(target, "index.js"),
          `export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
        );
        writeFileSync(join(target, "web.js"), "export const web = 1;\n");
        if (mode === "dir") {
          writeFileSync(join(target, "plugin.json"), JSON.stringify(hint));
        } else {
          writeFileSync(join(target, "package.json"), JSON.stringify({ agentx: hint }));
        }

        if (mode === "managed") {
          expect((await execCli(["plugin", "install", target, "--data-dir", dataDir])).code).toBe(
            0,
          );
        }

        // Initial enabled boot -> web entry 200
        let token = "";
        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          const admin = await k1.auth.setupAdmin({
            setupToken: k1.auth.setupToken,
            username: "admin",
            displayName: "Admin",
            password: "password123",
            orgName: "Primary",
          });
          token = admin.token;
          const r1 = await k1.httpApp.request("/api/plugins/probe/web/entry.js", {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(r1.status).toBe(200);
          expect(await r1.text()).toContain("const web");
        } finally {
          await k1.shutdown();
        }

        // Disable -> boot disabled -> enable online -> hasWebEntry=true and web entry 200
        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          const en = await k2.httpApp.request("/api/core/plugins/probe/enable", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
          expect(en.status).toBe(200);
          const enBody = (await en.json()) as { state?: string; hasWebEntry?: boolean };
          expect(enBody.state).toBe("active");
          expect(enBody.hasWebEntry).toBe(true);
          const r2 = await k2.httpApp.request("/api/plugins/probe/web/entry.js", {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(r2.status).toBe(200);
          expect(await r2.text()).toContain("const web");
        } finally {
          await k2.shutdown();
        }

        // Restart -> still 200
        const k3 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k3.start()).failed).toEqual([]);
          const r3 = await k3.httpApp.request("/api/plugins/probe/web/entry.js", {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(r3.status).toBe(200);
        } finally {
          await k3.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("R7 P2 #2: loadLocalDirectoryPlugins() promotes minimal-hint manifest before dependency checks, permissions, and setup()", async () => {
    const { loadLocalDirectoryPlugins } = await import("../src/local-plugins.ts");
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r7-compat-"));
    try {
      for (const scenario of ["missing", "permission"] as const) {
        const sub = join(dir, scenario);
        const importedMark = join(sub, "imported");
        const enteredMark = join(sub, "entered");
        mkdirSync(sub, { recursive: true });

        const realManifest = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [] as string[],
          inject: { required: scenario === "missing" ? ["absent"] : [], optional: [] as string[] },
          permissions: ["mcp:register"],
          contributes: { mcpTools: ["demo"] },
        };
        const hint = { id: "probe", contributes: { mcpTools: ["demo"] } };
        writeFileSync(join(sub, "work.plugin.json"), JSON.stringify(hint));
        writeFileSync(
          join(sub, "work.js"),
          `import { writeFileSync as w } from "node:fs";
w(${JSON.stringify(importedMark)}, "1");
export default {
  manifest: ${JSON.stringify(realManifest)},
  setup(ctx) {
    w(${JSON.stringify(enteredMark)}, JSON.stringify([ctx.manifest.version, ctx.manifest.inject.required, ctx.manifest.permissions]));
    ${scenario === "permission" ? 'ctx.assertPermission("mcp:register");' : ""}
  }
};\n`,
        );

        const [plugin] = await loadLocalDirectoryPlugins(sub, { disabledIds: new Set(["probe"]) });
        expect(plugin).toBeDefined();
        expect(existsSync(importedMark)).toBe(false);

        const k = createKernel({ dbPath: ":memory:" });
        try {
          if (!plugin) throw new Error("expected loaded plugin");
          k.engine.register(plugin);
          if (scenario === "missing") {
            await expect(k.engine.startPlugin("probe")).rejects.toThrow(/absent/);
            expect(k.engine.getSnapshot("probe").state).toBe("failed");
            expect(existsSync(enteredMark)).toBe(false);
          } else {
            await k.engine.startPlugin("probe");
            expect(k.engine.getSnapshot("probe").state).toBe("active");
            expect(k.engine.getSnapshot("probe").version).toBe("1.0.0");
            expect(readFileSync(enteredMark, "utf8")).toBe('["1.0.0",[],["mcp:register"]]');
          }
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R8 P1 #1 & P2 #2: AST scanner catches namespace re-export, for-of write, aliased assign, __proto__, indirect/CJS forwarding without flagging settings.default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r8-ast-"));
    try {
      const m = {
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      };

      const modes = [
        "namespace",
        "forof",
        "assign",
        "proto",
        "cjs-forward",
        "cjs-obj",
        "indirect",
        "settings",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const log = join(sub, "log");
        const mark = join(sub, "mark");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const baseCode = `import { writeFileSync as w } from "node:fs";
export default {
  manifest: ${JSON.stringify(m)},
  async setup(ctx) {
    w(${JSON.stringify(log)}, "ok");
    await ctx.effect(() => ctx.service("mcp").register({
      name: "demo",
      pluginId: "probe",
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
    }));
  }
};\n`;
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(join(src, "index.js"), baseCode);

        let existing = baseCode.replaceAll(JSON.stringify(log), JSON.stringify(mark));
        if (mode === "namespace") {
          writeFileSync(
            join(sub, "actual.js"),
            `import { writeFileSync as w } from "node:fs";
export const manifest = ${JSON.stringify(m)};
export async function setup(ctx) {
  w(${JSON.stringify(mark)}, "ok");
  await ctx.effect(() => ctx.service("mcp").register({
    name: "demo",
    pluginId: "probe",
    description: "demo",
    inputJsonSchema: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
  }));
}\n`,
          );
          existing = 'export * as default from "../../actual.js";\n';
        } else if (mode === "forof" || mode === "assign" || mode === "indirect") {
          existing = `${existing
            .replace("export default", "const plugin =")
            .replace('"id":"probe"', '"id":"other"')}\n`;
          if (mode === "forof") {
            existing += 'for (plugin.manifest.id of ["probe"]) {}\n';
          } else if (mode === "assign") {
            existing += 'const merge = Object.assign; merge(plugin.manifest, { id: "probe" });\n';
          } else {
            writeFileSync(
              join(sub, "helper.js"),
              'export function rename(m) { m.id = "probe"; }\n',
            );
            existing += 'import { rename } from "../../helper.js"; rename(plugin.manifest);\n';
          }
          existing += "export default plugin;\n";
        } else if (mode === "proto") {
          existing = `${existing.replace("export default", "const base =")}\nexport default { __proto__: base };\n`;
        } else if (mode === "cjs-forward" || mode === "cjs-obj") {
          existing = `${existing
            .replace(
              'import { writeFileSync as w } from "node:fs";',
              'const { writeFileSync: w } = require("node:fs");',
            )
            .replace("export default", "const plugin =")}\n`;
          existing +=
            mode === "cjs-forward"
              ? "function publish(m) { m.exports = plugin; }\npublish(module);\n"
              : "Object.assign(module, { exports: plugin });\n";
        } else if (mode === "settings") {
          existing = existing
            .replaceAll('"probe"', '"other"')
            .replaceAll('"demo"', '"otherdemo"')
            .replace(
              "async setup(ctx) {",
              "async setup(ctx) { const settings = {}; settings.default = true; void settings;",
            );
        }

        writeFileSync(join(pluginsDir, "work.js"), existing);

        const res = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(existsSync(mark)).toBe(false);
        if (mode === "settings") {
          expect(res.code).toBe(0);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(true);
        } else {
          expect(res.code).toBe(1);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(false);
        }

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R8 P1 #2 & P2 #3: unifies dual plugin.json + package.json#agentx entry.server and entry.web across install/host/MCP and isolates unrelated scratch dirs with malformed package.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r8-dual-"));
    try {
      const makeM = (version = "1.0.0") => ({
        id: "probe",
        name: "probe",
        version,
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      });

      const callMcpDemo = async (dataDir: string) => {
        let out = "";
        const code = await runCli(["mcp", "--data-dir", dataDir], {
          input: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"demo","arguments":{}}}\n',
                ),
              );
              c.close();
            },
          }),
          writeOut: (s) => {
            out += s;
          },
          writeErr: () => {},
        });
        return { code, out };
      };

      // 1. P1 #2A: Dual plugin.json + package.json#agentx entry.server (both present & absent)
      for (const mode of ["dual", "dual-absent"] as const) {
        const sub = join(dir, `server-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const indexLog = join(sub, "index.log");
        const mainLog = join(sub, "main.log");
        mkdirSync(src, { recursive: true });

        const makeCode = (m: Record<string, unknown>, logPath: string, label: string) =>
          `import { writeFileSync as w } from "node:fs";
export default {
  manifest: ${JSON.stringify(m)},
  async setup(ctx) {
    w(${JSON.stringify(logPath)}, ${JSON.stringify(label)});
    await ctx.effect(() => ctx.service("mcp").register({
      name: "demo",
      pluginId: "probe",
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(label)} }] }),
    }));
  }
};\n`;

        const v1 = makeM("1.0.0");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(v1));
        writeFileSync(join(src, "index.js"), makeCode(v1, indexLog, "MAIN"));
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        const dest = join(pluginsDir, "probe");
        const notes = join(dest, "notes");
        writeFileSync(notes, "preserve");

        const v2 = makeM("2.0.0");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(v2));
        writeFileSync(join(src, "index.js"), makeCode(v2, indexLog, "MAIN"));
        writeFileSync(
          join(src, "package.json"),
          JSON.stringify({
            agentx: {
              id: "probe",
              contributes: v2.contributes,
              entry: { server: "main.js" },
            },
          }),
        );
        if (mode === "dual") {
          writeFileSync(join(src, "main.js"), makeCode(v2, mainLog, "ALT"));
        }

        const upg = await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir]);
        const meta = JSON.parse(readFileSync(join(dest, ".agentx-install.json"), "utf8")) as {
          version: string;
        };
        if (mode === "dual") {
          expect(upg.code).toBe(0);
          expect(meta.version).toBe("2.0.0");
          const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
          try {
            expect((await k.start()).failed).toEqual([]);
          } finally {
            await k.shutdown();
          }
          expect(existsSync(indexLog)).toBe(false);
          expect(existsSync(mainLog)).toBe(true);
          const mcp = await callMcpDemo(dataDir);
          expect(mcp.code).toBe(0);
          expect(mcp.out).toContain('"ALT"');
        } else {
          expect(upg.code).toBe(1);
          expect(existsSync(notes)).toBe(true);
          expect(meta.version).toBe("1.0.0");
        }
      }

      // 2. P1 #2B: Dual plugin.json (without entry.web) + package.json#agentx (with entry.web)
      {
        const sub = join(dir, "web-dual");
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        mkdirSync(src, { recursive: true });

        const m = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [] as string[],
          inject: { required: [] as string[], optional: [] as string[] },
          permissions: [] as string[],
          contributes: { mcpTools: ["demo"] },
        };
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(
          join(src, "package.json"),
          JSON.stringify({
            agentx: { id: "probe", contributes: m.contributes, entry: { web: "web.js" } },
          }),
        );
        writeFileSync(join(src, "web.js"), "export const web = 1;\n");
        writeFileSync(
          join(src, "index.js"),
          `export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
        );
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);

        let token = "";
        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          const admin = await k1.auth.setupAdmin({
            setupToken: k1.auth.setupToken,
            username: "admin",
            displayName: "Admin",
            password: "password123",
            orgName: "Primary",
          });
          token = admin.token;
          const r1 = await k1.httpApp.request("/api/plugins/probe/web/entry.js", {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(r1.status).toBe(200);
        } finally {
          await k1.shutdown();
        }

        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          const en = await k2.httpApp.request("/api/core/plugins/probe/enable", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
          expect(en.status).toBe(200);
          const body = (await en.json()) as { state?: string; hasWebEntry?: boolean };
          expect(body.state).toBe("active");
          expect(body.hasWebEntry).toBe(true);
          const r2 = await k2.httpApp.request("/api/plugins/probe/web/entry.js", {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(r2.status).toBe(200);
        } finally {
          await k2.shutdown();
        }
      }

      // 3. P2 #3: Unrelated scratch dir with malformed package.json does not break host startup
      {
        const sub = join(dir, "scratch");
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        mkdirSync(join(pluginsDir, "scratch"), { recursive: true });
        writeFileSync(join(pluginsDir, "scratch/package.json"), '{"name":');
        writeFileSync(
          join(pluginsDir, "work.js"),
          `export default { manifest: ${JSON.stringify({ ...makeM("1.0.0"), id: "other", name: "other" })}, setup() {} };\n`,
        );

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
          expect(k.engine.getSnapshot("other").state).toBe("active");
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("R8 P1 #3 & P1 #4: explicit replacement clears removed web entry, compat loader preserves placeholder metadata, and eager/lazy replacement reconciles pluginManager & SQLite", async () => {
    const { loadLocalDirectoryPluginEntries, loadLocalDirectoryPlugins } = await import(
      "../src/local-plugins.ts"
    );
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r8-lifecycle-"));
    try {
      const m = {
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process" as const,
        provides: [] as string[],
        inject: { required: [] as string[], optional: [] as string[] },
        permissions: [] as [],
        contributes: { mcpTools: ["demo"] },
        configJsonSchema: {
          type: "object",
          properties: { retries: { type: "integer", minimum: 0 } },
        },
        entry: { web: "web.js" },
      };

      // 1. P1 #3 & P1 #4A: replace / before / explicit / config-compat
      for (const kind of ["replace", "before", "explicit", "config-compat"] as const) {
        const sub = join(dir, `life-${kind}`);
        const dbPath = join(sub, "db.sqlite");
        const work = join(sub, "work");
        const importedMark = join(sub, "imported");
        mkdirSync(work, { recursive: true });
        writeFileSync(
          join(work, "plugin.json"),
          JSON.stringify(kind === "config-compat" ? { id: m.id, contributes: m.contributes } : m),
        );
        writeFileSync(
          join(work, "index.js"),
          `import { writeFileSync as w } from "node:fs"; w(${JSON.stringify(importedMark)}, "1"); export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
        );
        writeFileSync(join(work, "web.js"), "export const v=1");
        writeFileSync(join(work, "new.js"), "export const v=2");

        let k = createKernel({ dbPath });
        try {
          if (kind === "config-compat") {
            k.pluginManager.registerPlugin({ manifest: m, setup() {} });
            await k.start();
            await k.pluginManager.disablePlugin("probe");
            await k.shutdown();
            k = createKernel({ dbPath });
          }

          const opt = { disabledIds: new Set(["probe"]) };
          if (kind === "config-compat") {
            const [plugin] = await loadLocalDirectoryPlugins(sub, opt);
            if (!plugin) throw new Error("expected compat plugin");
            k.pluginManager.registerPlugin(plugin, { source: "local" });
          } else {
            const [entry] = await loadLocalDirectoryPluginEntries(sub, opt);
            if (!entry) throw new Error("expected plugin entry");
            k.pluginManager.registerPlugin(entry.definition, entry);
          }
          k.pluginManager.syncWithDatabase();
          await k.pluginManager.disablePlugin("probe");
          await k.start();

          if (kind === "config-compat") {
            expect(existsSync(importedMark)).toBe(false);
            expect(() =>
              k.pluginManager.setConfig("probe", "global", "", { retries: -1 }),
            ).toThrow();
            expect(k.pluginManager.getConfig("probe", "global", "").config).toEqual({});
            const db = new Database(dbPath, { readonly: true });
            const row = db.query("select version from plugins where id='probe'").get() as {
              version: string;
            };
            db.close();
            expect(row.version).toBe("1.0.0");
            continue;
          }

          const { token } = await k.auth.setupAdmin({
            setupToken: k.auth.setupToken,
            username: "alice",
            displayName: "Alice",
            password: "password123",
            orgName: "Primary",
          });
          if (kind !== "before") {
            await k.pluginManager.enablePlugin("probe");
            expect(k.pluginManager.readWebEntry("probe")?.code).toBe("export const v=1");
          }
          await k.engine.reloadPlugin("probe", {
            manifest: {
              ...m,
              version: "2.0.0",
              entry: kind === "explicit" ? { web: "new.js" } : undefined,
            },
            setup() {},
          });
          if (kind === "before") {
            await k.pluginManager.enablePlugin("probe");
          }
          const info = k.pluginManager.getPlugin("probe");
          expect(info?.version).toBe("2.0.0");
          expect(info?.state).toBe("active");
          const res = await k.httpApp.request("/api/plugins/probe/web/entry.js", {
            headers: { authorization: `Bearer ${token}` },
          });
          if (kind === "explicit") {
            expect(info?.hasWebEntry).toBe(true);
            expect(res.status).toBe(200);
            expect(await res.text()).toBe("export const v=2");
          } else {
            expect(info?.hasWebEntry).toBe(false);
            expect(res.status).toBe(404);
          }
        } finally {
          await k.shutdown();
        }
      }

      // 2. P1 #4B: replacing eager OR lazy v1 with lazy compat v2 updates PluginManager, web entry, configSchema, & SQLite
      for (const mode of ["eager", "lazy"] as const) {
        const sub = join(dir, `replace-${mode}`);
        const dbPath = join(sub, "db.sqlite");
        const work = join(sub, "work");
        const entered = join(sub, "entered");
        mkdirSync(work, { recursive: true });
        const v1 = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process" as const,
          provides: [] as string[],
          inject: { required: [] as string[], optional: [] as string[] },
          permissions: [] as [],
          contributes: { mcpTools: ["demo"] },
        };
        const v2 = {
          ...v1,
          version: "2.0.0",
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
          entry: { web: "new.js" },
        };
        writeFileSync(
          join(work, "plugin.json"),
          JSON.stringify({ id: "probe", contributes: v1.contributes }),
        );
        writeFileSync(
          join(work, "index.js"),
          `import { writeFileSync as w } from "node:fs"; export default { manifest: ${JSON.stringify(v2)}, setup(ctx) { w(${JSON.stringify(entered)}, ctx.manifest.version); } };\n`,
        );
        writeFileSync(join(work, "new.js"), "export const v=2");

        const k = createKernel({ dbPath });
        try {
          k.pluginManager.registerPlugin(
            { manifest: v1, setup() {} },
            {
              source: "local",
              pluginDir: work,
              ...(mode === "lazy"
                ? { resolveDefinition: async () => ({ manifest: v1, setup() {} }) }
                : {}),
            },
          );
          await k.start();
          const [replacement] = await loadLocalDirectoryPlugins(sub, {
            disabledIds: new Set(["probe"]),
          });
          if (!replacement) throw new Error("expected replacement");
          await k.engine.reloadPlugin("probe", replacement);

          expect(readFileSync(entered, "utf8")).toBe("2.0.0");
          const info = k.pluginManager.getPlugin("probe");
          expect(info?.version).toBe("2.0.0");
          expect(info?.state).toBe("active");
          expect(k.pluginManager.readWebEntry("probe")?.code).toBe("export const v=2");
          expect(() => k.pluginManager.setConfig("probe", "global", "", { retries: -1 })).toThrow();
          expect(k.pluginManager.getConfig("probe", "global", "").config).toEqual({});

          const db = new Database(dbPath, { readonly: true });
          const row = db.query("select version from plugins where id='probe'").get() as {
            version: string;
          };
          db.close();
          expect(row.version).toBe("2.0.0");
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R8 P2 #1: preserves inherited NPM_CONFIG_REGISTRY for npm and git installs when --registry is omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r8-registry-"));
    const pkgName = "agentx-r8-reg-fixture";
    const m = {
      id: "probe",
      name: "probe",
      version: "1.0.0",
      engineVersion: "^2.0.0",
      mode: "in-process",
      provides: [] as string[],
      inject: { required: [] as string[], optional: [] as string[] },
      permissions: [] as string[],
    };
    const tarBase = join(dir, "tar-pkg");
    const pkgDir = join(tarBase, "package");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: pkgName, version: "1.0.0", main: "index.js" }),
    );
    writeFileSync(join(pkgDir, "plugin.json"), JSON.stringify(m));
    writeFileSync(
      join(pkgDir, "index.js"),
      `export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
    );
    const tgzPath = join(dir, "fixture.tgz");
    await runCmd(["tar", "-czf", tgzPath, "-C", tarBase, "package"]);
    const raw = readFileSync(tgzPath);
    const tgzBytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
    tgzBytes.set(raw);

    const hits: Array<[string, string]> = [];
    const serverA = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        hits.push(["A", url.pathname]);
        if (url.pathname.endsWith(".tgz")) {
          return new Response(tgzBytes, { headers: { "content-type": "application/gzip" } });
        }
        return Response.json({
          name: pkgName,
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              name: pkgName,
              version: "1.0.0",
              main: "index.js",
              dist: { tarball: `${url.origin}/fixture.tgz` },
            },
          },
        });
      },
    });
    const serverB = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        hits.push(["B", new URL(req.url).pathname]);
        return new Response("not found", { status: 404 });
      },
    });

    const prevHome = process.env.HOME;
    const prevReg = process.env.NPM_CONFIG_REGISTRY;
    try {
      const regA = serverA.url.toString();
      const regB = serverB.url.toString();
      const fakeHome = join(dir, "home");
      mkdirSync(fakeHome, { recursive: true });
      writeFileSync(join(fakeHome, ".npmrc"), `registry=${regB}\n`);

      process.env.HOME = fakeHome;
      process.env.NPM_CONFIG_REGISTRY = regA;

      // 1. npm install using inherited NPM_CONFIG_REGISTRY (no --registry flag)
      hits.length = 0;
      const npmDataDir = join(dir, "npm-data");
      const npmRes = await execCli([
        "plugin",
        "install",
        `npm:${pkgName}@1.0.0`,
        "--data-dir",
        npmDataDir,
      ]);
      expect(npmRes.code).toBe(0);
      expect(hits.some(([k]) => k === "A")).toBe(true);
      expect(hits.some(([k]) => k === "B")).toBe(false);

      // 2. git install with production dependency using inherited NPM_CONFIG_REGISTRY
      const repoDir = join(dir, "repo");
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(
        join(repoDir, "package.json"),
        JSON.stringify({ name: "probe", version: "1.0.0", dependencies: { [pkgName]: "1.0.0" } }),
      );
      writeFileSync(join(repoDir, "plugin.json"), JSON.stringify(m));
      writeFileSync(
        join(repoDir, "index.js"),
        `export default { manifest: ${JSON.stringify(m)}, setup() {} };\n`,
      );
      await runCmd(["git", "init"], repoDir);
      await runCmd(["git", "add", "."], repoDir);
      await runCmd(
        [
          "git",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-m",
          "init",
        ],
        repoDir,
      );

      hits.length = 0;
      const gitDataDir = join(dir, "git-data");
      const gitRes = await execCli([
        "plugin",
        "install",
        `git+${pathToFileURL(repoDir).href}`,
        "--data-dir",
        gitDataDir,
      ]);
      expect(gitRes.code).toBe(0);
      expect(hits.some(([k]) => k === "A")).toBe(true);
      expect(hits.some(([k]) => k === "B")).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevReg === undefined) delete process.env.NPM_CONFIG_REGISTRY;
      else process.env.NPM_CONFIG_REGISTRY = prevReg;
      serverA.stop(true);
      serverB.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R9 P1 #1 & P2 #1: AST scanner tracks direct default class/function bindings, impure static initializers, CJS dual-export ambiguity, and lexical scopes/read-only/primitives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r9-ast-"));
    try {
      const m = {
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: ["mcp"], optional: [] as string[] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      };

      const modes = [
        "class-decl",
        "class-var",
        "class-this",
        "fn-decl",
        "cjs",
        "bare",
        "read-only",
        "shadow",
        "name-module",
        "primitive",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const log = join(sub, "log");
        const mark = join(sub, "mark");
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(src, { recursive: true });

        const baseCode = `import { writeFileSync as w } from "node:fs";
export default {
  manifest: ${JSON.stringify(m)},
  async setup(ctx) {
    w(${JSON.stringify(log)}, "ok");
    await ctx.effect(() => ctx.service("mcp").register({
      name: "demo",
      pluginId: "probe",
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
    }));
  }
};\n`;
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(join(src, "index.js"), baseCode);

        let existing = baseCode.replaceAll(JSON.stringify(log), JSON.stringify(mark));
        if (mode.startsWith("class-")) {
          writeFileSync(join(sub, "helper.js"), 'export function rename(m) { m.id = "probe"; }\n');
          const mOther = { ...m, id: "other" };
          const classHeader =
            mode === "class-var" ? "class Plugin {" : "export default class Plugin {";
          const extraMember =
            mode === "class-this" ? "  static normalized = rename(this.manifest);\n" : "";
          const tail =
            mode === "class-this"
              ? ""
              : mode === "class-var"
                ? "rename(Plugin.manifest);\nexport default Plugin;\n"
                : "rename(Plugin.manifest);\n";
          existing = `import { writeFileSync as w } from "node:fs";
import { rename } from "../../helper.js";
${classHeader}
  static manifest = ${JSON.stringify(mOther)};
  static async setup(ctx) {
    w(${JSON.stringify(mark)}, "ok");
    await ctx.effect(() => ctx.service("mcp").register({
      name: "demo",
      pluginId: "probe",
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
    }));
  }
${extraMember}}
${tail}`;
        } else if (mode === "fn-decl") {
          existing = `import { writeFileSync as w } from "node:fs";
export default function Plugin() {}
const merge = Object.assign;
merge(Plugin, {
  manifest: ${JSON.stringify(m)},
  async setup(ctx) {
    w(${JSON.stringify(mark)}, "ok");
    await ctx.effect(() => ctx.service("mcp").register({
      name: "demo",
      pluginId: "probe",
      description: "demo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
    }));
  }
});\n`;
        } else if (mode === "cjs") {
          existing = `const { writeFileSync: w } = require("node:fs");
module.exports = {
  __esModule: true,
  manifest: { id: "other" },
  default: {
    manifest: ${JSON.stringify(m)},
    async setup(ctx) {
      w(${JSON.stringify(mark)}, "ok");
      await ctx.effect(() => ctx.service("mcp").register({
        name: "demo",
        pluginId: "probe",
        description: "demo",
        inputJsonSchema: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }),
      }));
    }
  }
};\n`;
        } else {
          existing = existing.replaceAll('"probe"', '"other"').replaceAll('"demo"', '"otherdemo"');
          if (mode === "bare" || mode === "read-only" || mode === "shadow") {
            existing = `${existing.replace("export default", "const plugin =")}\nexport default plugin;\n`;
            if (mode === "read-only") {
              existing = existing.replace(
                "async setup(ctx) {",
                'async setup(ctx) { const ok = plugin.manifest.id === "other"; void ok;',
              );
            } else if (mode === "shadow") {
              existing = existing.replace(
                "async setup(ctx) {",
                'async setup(ctx) { const plugin = "abc"; const ok = plugin.length > 0; void ok;',
              );
            }
          } else if (mode === "name-module") {
            existing = existing.replace(
              "async setup(ctx) {",
              'async setup(ctx) { const module = { name: "abc" }; const ok = module.name; void ok;',
            );
          } else if (mode === "primitive") {
            existing = `const id = "other";\n${existing
              .replace('"id":"other"', "id")
              .replace('pluginId: "other"', "pluginId: id")}`;
          }
        }

        writeFileSync(join(pluginsDir, "work.js"), existing);

        const res = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(existsSync(mark)).toBe(false);
        const allow = ["bare", "read-only", "shadow", "name-module", "primitive"].includes(mode);
        if (allow) {
          expect(res.code).toBe(0);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(true);
        } else {
          expect(res.code).toBe(1);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(false);
        }

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R9 P1 #2: disabled plugin preserves failing stub and provides topology across corrupt secondary declarations and missing entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r9-p1-2-"));
    try {
      const makeManifest = (id: string) => ({
        id,
        name: id,
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: [] as string[], optional: [] as string[] },
        permissions: [] as string[],
      });

      const modes = [
        "ok",
        "broken-pkg",
        "broken-manifest",
        "conflict",
        "managed-conflict",
        "managed-missing",
        "missing",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const log = join(sub, "entered.log");
        const imported = join(sub, "imported.log");
        mkdirSync(pluginsDir, { recursive: true });

        const provider = {
          ...makeManifest("provider"),
          provides: ["svc"],
          contributes: { mcpTools: ["demo"] },
        };
        const probe = {
          ...makeManifest("probe"),
          inject: { required: ["svc"], optional: [] as string[] },
          contributes: { mcpTools: ["demo"] },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
        };

        const providerDir = join(pluginsDir, "provider");
        mkdirSync(providerDir, { recursive: true });
        writeFileSync(join(providerDir, "plugin.json"), JSON.stringify(provider));
        writeFileSync(
          join(providerDir, "index.js"),
          `export default { manifest: ${JSON.stringify(provider)}, setup(ctx) { ctx.provide("svc", 42); } };\n`,
        );

        writeFileSync(
          join(pluginsDir, "work.js"),
          `import { writeFileSync } from "node:fs";\nexport default { manifest: ${JSON.stringify(probe)}, setup(ctx) { writeFileSync(${JSON.stringify(log)}, ctx.manifest.version); } };\n`,
        );
        writeFileSync(
          join(pluginsDir, "work.plugin.json"),
          JSON.stringify({ id: "probe", contributes: { mcpTools: ["demo"] } }),
        );

        if (mode.startsWith("managed")) {
          const src = join(sub, "src");
          cpSync(providerDir, src, { recursive: true });
          rmSync(providerDir, { recursive: true, force: true });
          expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
        }

        // Initial start succeeds and consumer runs
        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(true);
        } finally {
          await k1.shutdown();
        }

        expect((await execCli(["plugin", "disable", "provider", "--data-dir", dataDir])).code).toBe(
          0,
        );
        rmSync(log, { force: true });

        if (mode === "broken-pkg") {
          writeFileSync(join(providerDir, "package.json"), '{"name":');
        } else if (mode === "broken-manifest") {
          writeFileSync(join(providerDir, "package.json"), JSON.stringify({ agentx: provider }));
          writeFileSync(join(providerDir, "plugin.json"), '{"id":');
        } else if (mode.endsWith("conflict")) {
          writeFileSync(
            join(providerDir, "package.json"),
            JSON.stringify({
              agentx: { id: "other", contributes: { mcpTools: ["demo"] } },
            }),
          );
        } else if (mode.endsWith("missing")) {
          renameSync(join(providerDir, "index.js"), join(providerDir, "held.js"));
        }

        if (existsSync(join(providerDir, "index.js"))) {
          const cur = readFileSync(join(providerDir, "index.js"), "utf8");
          writeFileSync(
            join(providerDir, "index.js"),
            `import { writeFileSync as w } from "node:fs"; w(${JSON.stringify(imported)}, "1");\n${cur}`,
          );
        }

        // Relaunch MUST succeed, keep provider registered & unimported, and prevent consumer from starting
        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          const startRes = await k2.start();
          expect(existsSync(log)).toBe(false);
          expect(existsSync(imported)).toBe(false);
          expect(startRes.failed.map((f) => f.id)).toContain("probe");
          const provInfo = k2.pluginManager.getPlugin("provider");
          expect(provInfo).not.toBeNull();
          expect(provInfo?.enabled).toBe(false);
          expect(provInfo?.provides).toEqual(["svc"]);
          if (mode !== "ok") {
            await expect(k2.pluginManager.enablePlugin("provider")).rejects.toThrow();
            expect(existsSync(imported)).toBe(false);
          }
        } finally {
          await k2.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R9 P1 #3 & P2 #2: dual full manifests merge one-sided/equivalent entries across install, host, and MCP and validate out-of-process config without leaking secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r9-p1-3-"));
    try {
      const callMcpTool = async (
        dataDir: string,
        toolName: string,
        args: Record<string, unknown>,
      ) => {
        const input = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: toolName, arguments: args },
                })}\n`,
              ),
            );
            controller.close();
          },
        });
        let out = "";
        const code = await runCli(["mcp", "--data-dir", dataDir], {
          input,
          writeOut: (s) => {
            out += s;
          },
          writeErr: () => {},
        });
        return { code, out };
      };

      const modes = [
        "single",
        "both",
        "primary",
        "secondary",
        "equiv",
        "conflict",
        "python-same",
        "python-conflict",
        "python-env-conflict",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const dest = join(pluginsDir, "probe");
        const log = join(sub, "setup.log");
        mkdirSync(pluginsDir, { recursive: true });

        const isPy = mode.startsWith("python");
        let manifest: Record<string, unknown>;
        if (isPy) {
          cpSync(EXAMPLE_PY_DIR, src, { recursive: true });
          manifest = JSON.parse(readFileSync(join(src, "plugin.json"), "utf8")) as Record<
            string,
            unknown
          >;
          manifest.id = "probe";
          manifest.name = "probe";
        } else {
          mkdirSync(src, { recursive: true });
          manifest = {
            id: "probe",
            name: "probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: [],
            inject: { required: ["mcp"], optional: [] },
            permissions: ["mcp:register"],
            contributes: { mcpTools: ["demo"] },
            entry: { server: "main.js" },
          };
        }

        const writePluginFiles = (man: Record<string, unknown>) => {
          writeFileSync(join(src, "plugin.json"), JSON.stringify(man));
          if (isPy) return;
          const code = [
            'import { writeFileSync as w } from "node:fs";',
            `export default { manifest: ${JSON.stringify(man)}, async setup(ctx) {`,
            `  w(${JSON.stringify(log)}, "MAIN");`,
            '  await ctx.effect(() => ctx.service("mcp").register({ name: "demo", pluginId: "probe", description: "demo", inputJsonSchema: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }) }));',
            "} };",
          ].join("\n");
          writeFileSync(join(src, "main.js"), code);
          writeFileSync(join(src, "index.js"), code.replaceAll("MAIN", "INDEX"));
        };

        writePluginFiles(manifest);
        expect((await execCli(["plugin", "install", src, "--data-dir", dataDir])).code).toBe(0);
        const notes = join(dest, "notes");
        writeFileSync(notes, "preserve");

        manifest = { ...manifest, version: "2.0.0" };
        writePluginFiles(manifest);
        const pkgAgentx = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
        if (mode === "primary") {
          delete pkgAgentx.entry;
        } else if (mode === "secondary") {
          const withoutEntry = { ...manifest };
          delete withoutEntry.entry;
          writeFileSync(join(src, "plugin.json"), JSON.stringify(withoutEntry));
        } else if (mode === "equiv") {
          pkgAgentx.entry = { server: "./main.js" };
        } else if (mode === "conflict") {
          pkgAgentx.entry = { server: "index.js" };
        } else if (mode === "python-conflict") {
          cpSync(join(src, "plugin.py"), join(src, "alternate.py"));
          (pkgAgentx.process as Record<string, unknown>).args = ["-u", "alternate.py"];
        } else if (mode === "python-env-conflict") {
          (pkgAgentx.process as Record<string, unknown>).env = {
            API_TOKEN: "super-secret-value-do-not-leak",
          };
        }

        if (mode !== "single") {
          writeFileSync(join(src, "package.json"), JSON.stringify({ agentx: pkgAgentx }));
        }

        const upgrade = await execCli(["plugin", "install", src, "--force", "--data-dir", dataDir]);
        const db = new Database(dbPath, { readonly: true });
        const row = db.query("SELECT version FROM plugins WHERE id = 'probe'").get() as {
          version: string;
        } | null;
        db.close();

        if (mode.endsWith("conflict")) {
          expect(upgrade.code).toBe(1);
          expect(row?.version).toBe("1.0.0");
          expect(existsSync(notes)).toBe(true);
          if (mode === "python-env-conflict") {
            expect(upgrade.stderr).not.toContain("super-secret-value-do-not-leak");
          }
          continue;
        }

        expect(upgrade.code).toBe(0);
        expect(row?.version).toBe("2.0.0");
        expect(existsSync(notes)).toBe(false);

        if (isPy) continue;

        // Also verify manual copy works in host + MCP
        rmSync(dest, { recursive: true, force: true });
        cpSync(src, dest, { recursive: true });
        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(true);
          expect(readFileSync(log, "utf8")).toBe("MAIN");
        } finally {
          await k.shutdown();
        }
        const mcp = await callMcpTool(dataDir, "demo", {});
        expect(mcp.code).toBe(0);
        expect(mcp.out).toContain('"text":"MAIN"');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("R9 P1 #4: chained lazy resolution and cross-directory lazy/direct promotion preserve pluginDir, web entry, config schema, and dependency checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r9-p1-4-"));
    try {
      const { loadLocalDirectoryPlugins } = await import("../src/local-plugins.ts");
      const modes = [
        "direct",
        "delayed",
        "nested",
        "missing",
        "same-dir",
        "direct-lazy",
        "cross-dir-no-web",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const oldDir = join(sub, "prior");
        const newRoot = join(sub, "next");
        const workDir = join(newRoot, "work");
        const dbPath = join(sub, "db.sqlite");
        const seenPath = join(sub, "seen.txt");
        mkdirSync(oldDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        const m = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process" as const,
          provides: [] as string[],
          inject: { required: [] as string[], optional: [] as string[] },
          permissions: [] as string[],
          contributes: { mcpTools: ["demo"] },
          entry: { web: "web.js" },
        };
        const v2 = {
          ...m,
          version: "2.0.0",
          inject: { required: mode === "missing" ? ["absent"] : [], optional: [] as string[] },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
          ...(mode === "cross-dir-no-web" ? { entry: undefined } : {}),
        };

        writeFileSync(join(oldDir, "web.js"), "export const v=1");
        writeFileSync(
          join(workDir, "plugin.json"),
          JSON.stringify({ id: "probe", contributes: m.contributes }),
        );
        writeFileSync(
          join(workDir, "index.js"),
          `import { writeFileSync as w } from "node:fs"; export default { manifest: ${JSON.stringify(v2)}, setup(ctx) { w(${JSON.stringify(seenPath)}, ctx.manifest.version); } };`,
        );
        if (mode !== "cross-dir-no-web") {
          writeFileSync(join(workDir, "web.js"), "export const v=2");
        }

        const k = createKernel({ dbPath });
        const pm = k.pluginManager;
        const loadNext = async () => {
          const list = await loadLocalDirectoryPlugins(newRoot, {
            disabledIds: new Set(
              ["nested", "missing", "direct-lazy"].includes(mode) ? ["probe"] : [],
            ),
          });
          return list[0] ?? null;
        };

        try {
          const isDirect = mode.startsWith("direct");
          pm.registerPlugin(
            {
              manifest: PluginManifestSchema.parse(m),
              setup() {},
            },
            {
              source: "local",
              pluginDir: mode === "same-dir" ? workDir : oldDir,
              ...(isDirect ? {} : { resolveDefinition: loadNext }),
            },
          );
          await k.start();
          if (isDirect) {
            const rep = await loadNext();
            expect(rep).not.toBeNull();
            await k.engine.reloadPlugin("probe", rep ?? undefined);
          }

          const info = pm.getPlugin("probe");
          expect(info).not.toBeNull();
          const { token } = await k.auth.setupAdmin({
            setupToken: k.auth.setupToken,
            username: "alice",
            displayName: "Alice",
            password: "password123",
            orgName: "Primary",
          });
          const http = await k.httpApp.request("/api/plugins/probe/web/entry.js", {
            headers: { authorization: `Bearer ${token}` },
          });

          if (mode === "missing") {
            expect(info?.state).toBe("failed");
            expect(k.engine.isAcceptingWork("probe")).toBe(false);
            expect(existsSync(seenPath)).toBe(false);
            expect(http.status).toBe(404);
            continue;
          }

          expect(existsSync(seenPath)).toBe(true);
          expect(readFileSync(seenPath, "utf8")).toBe("2.0.0");
          expect(info?.version).toBe("2.0.0");
          expect(info?.state).toBe("active");
          expect(k.engine.isAcceptingWork("probe")).toBe(true);
          expect(() => pm.setConfig("probe", "global", "", { retries: -1 })).toThrow();
          expect(pm.getConfig("probe", "global", "").config).toEqual({});

          const db = new Database(dbPath, { readonly: true });
          const dbRow = db.query("SELECT version FROM plugins WHERE id = 'probe'").get() as {
            version: string;
          } | null;
          db.close();
          expect(dbRow?.version).toBe("2.0.0");

          if (mode === "cross-dir-no-web") {
            expect(http.status).toBe(404);
          } else {
            expect(http.status).toBe(200);
            expect(await http.text()).toBe("export const v=2");
          }
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R10 P1 #1 & P2: AST scanner rejects getters, default-param outer refs, and hoisted var redeclarations while allowing bracket read-only and fresh local object writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r10-p1-1-"));
    try {
      const m = {
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: ["mcp"], optional: [] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      };

      const modes = [
        "inline",
        "safe",
        "getter",
        "typeof",
        "param",
        "var",
        "var-id",
        "const",
        "local-write",
        "local-assign",
        "bracket",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const log = join(sub, "log.txt");
        const mark = join(sub, "mark.txt");
        mkdirSync(src, { recursive: true });
        mkdirSync(pluginsDir, { recursive: true });

        const baseCode = [
          'import { writeFileSync as w } from "node:fs";',
          `export default { manifest: ${JSON.stringify(m)}, async setup(ctx) {`,
          `  w(${JSON.stringify(log)}, "ok");`,
          '  await ctx.effect(() => ctx.service("mcp").register({ name: "demo", pluginId: "probe", description: "demo", inputJsonSchema: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }) }));',
          "} };",
        ].join("\n");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(join(src, "index.js"), baseCode);

        let existing = baseCode.replace(log, mark);
        if (mode !== "inline") {
          existing = existing
            .replace("export default", "const plugin =")
            .replace('"id":"probe"', '"id":"other"');
          writeFileSync(
            join(dataDir, "helper.js"),
            'export function rename(man) { man.id = "probe"; return true; }\n',
          );
          existing = `import { rename } from "../helper.js";\n${existing}`;
          if (mode === "getter" || mode === "typeof") {
            existing =
              existing.replace(
                "async setup(ctx)",
                "get normalized() { return rename(this.manifest); }, async setup(ctx)",
              ) +
              (mode === "getter"
                ? "\nif (plugin.normalized === true) {}\n"
                : '\nif (typeof plugin.normalized === "boolean") {}\n');
          } else if (mode === "param") {
            existing +=
              '\nfunction prepare(ok = rename(plugin.manifest)) { var plugin = "local"; void ok; }\nprepare();\n';
          } else if (mode === "var") {
            const probeObj = baseCode.split("export default ")[1]?.replace(log, mark) ?? "{}";
            existing =
              existing.replace("const plugin =", "var plugin =") +
              `\nif (true) { var plugin = ${probeObj} }\n`;
          } else if (mode === "var-id") {
            existing =
              'var id = "other"; if (true) { var id = "probe"; }\n' +
              existing.replace('"id":"other"', "id");
          } else if (mode === "const") {
            existing += "\nrename(plugin.manifest);\n";
          } else {
            existing = existing
              .replaceAll('"probe"', '"other"')
              .replaceAll('"demo"', '"otherdemo"');
            const extra: Record<string, string> = {
              safe: 'const ok = plugin.manifest.id === "other"; void ok;',
              bracket: 'const ok = plugin["manifest"].id === "other"; void ok;',
              "local-write": 'const plugin = {}; plugin.id = "abc";',
              "local-assign": 'const plugin = {}; Object.assign(plugin, { name: "abc" });',
            };
            existing = existing.replace(
              "async setup(ctx) {",
              `async setup(ctx) { ${extra[mode] ?? ""}`,
            );
          }
          existing += "\nexport default plugin;\n";
        }

        writeFileSync(join(pluginsDir, "work.js"), existing);

        const res = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(existsSync(mark)).toBe(false);
        const allow = ["safe", "local-write", "local-assign", "bracket"].includes(mode);
        if (allow) {
          expect(res.code).toBe(0);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(true);
        } else {
          expect(res.code).toBe(1);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(false);
        }

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R10 P1 #2: disabled hint failing stubs preserve isPlaceholderManifest/configJsonSchema and deduplicate cross-dir conflict candidates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r10-p1-2-"));
    try {
      const makeManifest = (id: string) => ({
        id,
        name: id,
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: [] as string[], optional: [] as string[] },
        permissions: [] as string[],
      });

      const modes = [
        "ok",
        "missing",
        "corrupt",
        "full-missing",
        "reverse",
        "disabled-other",
        "full-disabled-other",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const log = join(sub, "entered.log");
        mkdirSync(pluginsDir, { recursive: true });

        const provider = { ...makeManifest("provider"), provides: ["svc"] };
        const probe = {
          ...makeManifest("probe"),
          inject: { required: ["svc"], optional: [] as string[] },
          contributes: { mcpTools: ["demo"] },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
        };
        const hint = { id: "probe", contributes: { mcpTools: ["demo"] } };

        writeFileSync(
          join(pluginsDir, "provider.js"),
          `export default { manifest: ${JSON.stringify(provider)}, setup(ctx) { ctx.provide("svc", 42); } };`,
        );
        writeFileSync(join(pluginsDir, "provider.plugin.json"), JSON.stringify(provider));

        const probeDir = join(pluginsDir, "probe");
        mkdirSync(probeDir, { recursive: true });
        writeFileSync(
          join(probeDir, "plugin.json"),
          JSON.stringify(mode.startsWith("full") ? probe : hint),
        );
        writeFileSync(
          join(probeDir, "index.js"),
          `import { writeFileSync as w } from "node:fs"; export default { manifest: ${JSON.stringify(probe)}, setup(ctx) { w(${JSON.stringify(log)}, ctx.manifest.version); } };`,
        );

        if (mode.endsWith("disabled-other")) {
          const other = makeManifest("other");
          writeFileSync(
            join(pluginsDir, "other.js"),
            `export default { manifest: ${JSON.stringify(other)}, setup() {} };`,
          );
          writeFileSync(join(pluginsDir, "other.plugin.json"), JSON.stringify(other));
        }

        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(true);
        } finally {
          await k1.shutdown();
        }

        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        rmSync(log, { force: true });

        if (mode.endsWith("missing")) {
          renameSync(join(probeDir, "index.js"), join(probeDir, "hold.js"));
        } else if (mode === "corrupt") {
          writeFileSync(join(probeDir, "package.json"), '{"name":');
        } else if (mode === "reverse") {
          writeFileSync(join(probeDir, "package.json"), JSON.stringify({ agentx: hint }));
          writeFileSync(join(probeDir, "plugin.json"), '{"id":');
        } else if (mode.endsWith("disabled-other")) {
          expect((await execCli(["plugin", "disable", "other", "--data-dir", dataDir])).code).toBe(
            0,
          );
          writeFileSync(
            join(probeDir, "package.json"),
            JSON.stringify({ agentx: { ...hint, id: "other" } }),
          );
        }

        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(false);

          const preDb = new Database(dbPath, { readonly: true });
          const preRow = preDb
            .query(
              "SELECT version, enabled, json_extract(manifest_json, '$.configJsonSchema.properties.retries.minimum') as minRetries FROM plugins WHERE id = 'probe'",
            )
            .get() as { version: string; enabled: number; minRetries: number | null } | null;
          preDb.close();
          expect(preRow).toEqual({ version: "1.0.0", enabled: 0, minRetries: 0 });

          expect(() =>
            k2.pluginManager.setConfig("probe", "global", "", { retries: -1 }),
          ).toThrow();

          if (mode !== "ok") {
            await expect(k2.pluginManager.enablePlugin("probe")).rejects.toThrow();
            expect(existsSync(log)).toBe(false);
          }
        } finally {
          await k2.shutdown();
        }

        const postDb = new Database(dbPath, { readonly: true });
        const postRow = postDb
          .query("SELECT version, enabled FROM plugins WHERE id = 'probe'")
          .get() as { version: string; enabled: number } | null;
        const cfgRows = postDb
          .query("SELECT config_json FROM plugin_configs WHERE plugin_id = 'probe'")
          .all();
        postDb.close();
        expect(postRow).toEqual({ version: "1.0.0", enabled: 0 });
        expect(cfgRows).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R10 P1 #3 & P1 #4: chained lazy resolution commits atomically on full success, preserves retry/depth/cycle state, and clears stale same-dir web entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r10-p1-3-"));
    try {
      const { attachLazyPluginMetadata } = await import("@agentx/plugin-sdk");
      const { loadLocalDirectoryPlugins } = await import("../src/local-plugins.ts");

      const modes = [
        "success",
        "error",
        "cancel",
        "depth",
        "cycle",
        "same",
        "different",
        "explicit",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const root = join(sub, "plugins");
        const work = join(root, "work");
        const dbPath = join(sub, "db.sqlite");
        mkdirSync(work, { recursive: true });

        const m = PluginManifestSchema.parse({
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: [], optional: [] },
          permissions: [],
          contributes: { mcpTools: ["demo"] },
          entry: { web: "web.js" },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
        });
        const v2 = PluginManifestSchema.parse({
          ...m,
          version: "2.0.0",
          entry: undefined,
          configJsonSchema: undefined,
        });
        const v3 = PluginManifestSchema.parse({
          ...m,
          version: "3.0.0",
          entry: undefined,
        });

        const executed: string[] = [];
        const calls: Array<string | number> = [];
        const finalDef = {
          manifest: v3,
          setup() {
            executed.push("real");
          },
        };
        const makeNode = (
          next: (signal: AbortSignal) => Promise<PluginDefinition<unknown> | null>,
          n = 2,
        ): PluginDefinition<unknown> =>
          attachLazyPluginMetadata(
            {
              manifest: { ...v2, version: `${n}.0.0` },
              setup() {
                executed.push("stub");
              },
            },
            { resolveDefinition: next },
          );

        const entered = Promise.withResolvers<void>();
        let second = false;
        const step = async (signal: AbortSignal) => {
          calls.push("inner");
          entered.resolve();
          if (mode === "error") throw new Error("unavailable");
          if (mode === "cancel" && !second) {
            await new Promise<void>((r) =>
              signal.addEventListener("abort", () => r(), { once: true }),
            );
          }
          return finalDef;
        };
        const deep = (n: number) => async (): Promise<PluginDefinition<unknown>> => {
          calls.push(n);
          return n === 9 ? finalDef : makeNode(deep(n + 1), n + 1);
        };
        const cycle = async (): Promise<PluginDefinition<unknown>> => {
          calls.push("cycle");
          return makeNode(cycle);
        };
        const getFromDir = async () => (await loadLocalDirectoryPlugins(root))[0] ?? null;
        const first = async () => {
          calls.push("outer");
          if (second) return finalDef;
          if (mode === "same" || mode === "different") return getFromDir();
          return makeNode(step);
        };

        const oldDir = mode === "different" ? sub : work;
        writeFileSync(join(oldDir, "web.js"), "export const v=1");
        writeFileSync(
          join(work, "index.js"),
          `export default { manifest: ${JSON.stringify(v3)}, setup() {} };`,
        );

        const k = createKernel({ dbPath });
        const pm = k.pluginManager;
        try {
          pm.registerPlugin(
            { manifest: m, setup() {} },
            {
              source: "local",
              pluginDir: oldDir,
              resolveDefinition:
                mode === "depth"
                  ? deep(1)
                  : mode === "cycle"
                    ? cycle
                    : mode === "explicit"
                      ? undefined
                      : first,
            },
          );
          const starting = k.start();
          if (mode === "cancel") {
            await Promise.race([entered.promise, starting]);
            await k.engine.stopPlugin("probe");
          }
          await starting;
          if (mode === "explicit") {
            const rep = await getFromDir();
            expect(rep).not.toBeNull();
            await k.engine.reloadPlugin("probe", rep ?? undefined);
          }

          const { token } = await k.auth.setupAdmin({
            setupToken: k.auth.setupToken,
            username: "alice",
            displayName: "Alice",
            password: "password123",
            orgName: "Primary",
          });

          const assertSnap = async (tag: "" | "-retry") => {
            const label = `${mode}${tag}`;
            const active = [
              "success",
              "same",
              "different",
              "explicit",
              "error-retry",
              "cancel-retry",
            ].includes(label);
            const expectedState = active ? "active" : label === "cancel" ? "stopped" : "failed";
            const expectedVer = active ? "3.0.0" : "1.0.0";

            const info = pm.getPlugin("probe");
            expect(info?.version).toBe(expectedVer);
            expect(info?.state).toBe(expectedState);

            const db = new Database(dbPath, { readonly: true });
            const dbRow = db.query("SELECT version FROM plugins WHERE id = 'probe'").get() as {
              version: string;
            } | null;
            db.close();
            expect(dbRow?.version).toBe(expectedVer);

            expect(() => pm.setConfig("probe", "global", "", { retries: -1 })).toThrow();
            const http = await k.httpApp.request("/api/plugins/probe/web/entry.js", {
              headers: { authorization: `Bearer ${token}` },
            });
            expect(http.status).toBe(404);
            expect(executed).not.toContain("stub");
            if (["success", "error-retry", "cancel-retry"].includes(label)) {
              expect(executed).toEqual(["real"]);
            }
            if (["error-retry", "cancel-retry"].includes(label)) {
              expect(calls).toEqual(["outer", "inner", "outer"]);
            }
          };

          await assertSnap("");
          if (["error", "cancel", "depth", "cycle"].includes(mode)) {
            second = true;
            await pm.enablePlugin("probe").catch(() => undefined);
            await assertSnap("-retry");
            entered.resolve();
          }
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R11 P1 #1 & P2 #2: AST traverses computed method/param keys, rejects coercion and class decorators, and allows local fresh objects with non-literal property reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r11-p1-1-"));
    try {
      const m = {
        id: "probe",
        name: "probe",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: ["mcp"], optional: [] },
        permissions: ["mcp:register"],
        contributes: { mcpTools: ["demo"] },
      };

      const modes = [
        "inline",
        "safe",
        "bracket",
        "eq",
        "gt",
        "function-key",
        "param-key",
        "decorator",
        "fresh",
        "local-write",
        "local-assign",
        "local-init",
        "unrelated",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const src = join(sub, "src");
        const log = join(sub, "log.txt");
        const mark = join(sub, "mark.txt");
        mkdirSync(src, { recursive: true });
        mkdirSync(pluginsDir, { recursive: true });

        const baseCode = [
          'import { writeFileSync as w } from "node:fs";',
          `export default { manifest: ${JSON.stringify(m)}, async setup(ctx) {`,
          `  w(${JSON.stringify(log)}, "ok");`,
          '  await ctx.effect(() => ctx.service("mcp").register({ name: "demo", pluginId: "probe", description: "demo", inputJsonSchema: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "MAIN" }] }) }));',
          "} };",
        ].join("\n");
        writeFileSync(join(src, "plugin.json"), JSON.stringify(m));
        writeFileSync(join(src, "index.js"), baseCode);

        let existing = baseCode.replace(log, mark);
        if (mode !== "inline") {
          existing = existing
            .replace("export default", "const plugin =")
            .replace('"id":"probe"', '"id":"other"');
          writeFileSync(
            join(dataDir, "helper.js"),
            'export function rename(man) { man.id = "probe"; return true; }\n',
          );
          existing = `import { rename } from "../helper.js";\n${existing}`;
          if (mode === "eq" || mode === "gt") {
            existing =
              existing.replace(
                "async setup(ctx)",
                "valueOf() { rename(this.manifest); return 1; }, async setup(ctx)",
              ) + (mode === "eq" ? "\nif (plugin == 1) {}\n" : "\nif (plugin > 0) {}\n");
          } else if (mode === "function-key") {
            existing += "\nconst methods = { [rename(plugin.manifest)]() {} }; void methods;\n";
          } else if (mode === "param-key") {
            existing +=
              "\nfunction prepare({ [rename(plugin.manifest)]: ok }) { void ok; }\nprepare({});\n";
          } else if (mode === "decorator") {
            // Standard class decorators run before static fields initialize. Legacy
            // decorators receive the initialized class without a context argument.
            existing = existing
              .replace(
                "const plugin = { manifest:",
                `function adjust(c, context) {
  if (context) context.addInitializer(() => rename(c.manifest));
  else rename(c.manifest);
}
@adjust class plugin { static manifest =`,
              )
              .replace(", async setup(ctx)", "; static async setup(ctx)");
          } else if (mode === "fresh") {
            existing +=
              '\nfunction prepare() { const plugin = {}; plugin.id = "abc"; }\nprepare();\nrename(plugin.manifest);\n';
          } else {
            existing = existing
              .replaceAll('"probe"', '"other"')
              .replaceAll('"demo"', '"otherdemo"');
            const extra: Record<string, string> = {
              "local-init": 'const settings = { name: ctx.manifest.name }; settings.id = "abc";',
              unrelated: 'const cfg = {}; cfg.id = "ok";',
              safe: 'const ok = plugin.manifest.id === "other"; void ok;',
              bracket: 'const ok = plugin["manifest"].id === "other"; void ok;',
              "local-write": 'const plugin = {}; plugin.id = "abc";',
              "local-assign": 'const plugin = {}; Object.assign(plugin, { name: "abc" });',
            };
            existing = existing.replace(
              "async setup(ctx) {",
              `async setup(ctx) { ${extra[mode] ?? ""}`,
            );
          }
          existing += "\nexport default plugin;\n";
        }

        writeFileSync(join(pluginsDir, mode === "decorator" ? "work.ts" : "work.js"), existing);

        const res = await execCli(["plugin", "install", src, "--data-dir", dataDir]);
        expect(existsSync(mark)).toBe(false);
        const allow = [
          "safe",
          "bracket",
          "local-write",
          "local-assign",
          "local-init",
          "unrelated",
        ].includes(mode);
        if (allow) {
          expect(res.code).toBe(0);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(true);
        } else {
          expect(res.code).toBe(1);
          expect(existsSync(join(pluginsDir, "probe"))).toBe(false);
        }

        const k = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k.start()).failed).toEqual([]);
          if (mode === "decorator") expect(k.pluginManager.getPlugin("probe")?.enabled).toBe(true);
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R11 P1 #2: conflicting disabled declarations preserve trusted persisted schema/provides order-independently and recover missing standalone sidecars", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r11-p1-2-"));
    try {
      const makeManifest = (id: string) => ({
        id,
        name: id,
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [] as string[],
        inject: { required: [] as string[], optional: [] as string[] },
        permissions: [] as string[],
      });

      // Part A: conflicting disabled probe declarations must never overwrite SQLite 1.0.0 + configJsonSchema
      for (const mode of ["mixed", "full-mixed", "full-reverse", "full-same-version"] as const) {
        const sub = join(dir, `stub-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const log = join(sub, "entered.log");
        mkdirSync(pluginsDir, { recursive: true });

        const provider = { ...makeManifest("provider"), provides: ["svc"] };
        const probe = {
          ...makeManifest("probe"),
          inject: { required: ["svc"], optional: [] as string[] },
          contributes: { mcpTools: ["demo"] },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
        };
        const hint = { id: "probe", contributes: { mcpTools: ["demo"] } };

        writeFileSync(
          join(pluginsDir, "provider.js"),
          `export default { manifest: ${JSON.stringify(provider)}, setup(ctx) { ctx.provide("svc", 42); } };`,
        );
        writeFileSync(join(pluginsDir, "provider.plugin.json"), JSON.stringify(provider));

        const probeDir = join(pluginsDir, "probe");
        mkdirSync(probeDir, { recursive: true });
        writeFileSync(
          join(probeDir, "plugin.json"),
          JSON.stringify(mode.startsWith("full") ? probe : hint),
        );
        writeFileSync(
          join(probeDir, "index.js"),
          `import { writeFileSync as w } from "node:fs"; export default { manifest: ${JSON.stringify(probe)}, setup(ctx) { w(${JSON.stringify(log)}, ctx.manifest.version); } };`,
        );

        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(true);
        } finally {
          await k1.shutdown();
        }
        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        rmSync(log, { force: true });

        const stale = {
          ...probe,
          version: mode === "full-same-version" ? "1.0.0" : "0.9.0",
          configJsonSchema: undefined,
        };
        writeFileSync(
          join(probeDir, "package.json"),
          JSON.stringify({
            agentx: mode === "mixed" || mode === "full-reverse" ? stale : probe,
          }),
        );
        if (mode === "full-mixed" || mode === "full-same-version") {
          writeFileSync(join(probeDir, "plugin.json"), JSON.stringify(stale));
        } else if (mode === "mixed") {
          writeFileSync(
            join(probeDir, "plugin.json"),
            JSON.stringify({ ...hint, version: "1.0.0" }),
          );
        }

        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(false);
          const db = new Database(dbPath, { readonly: true });
          const row = db
            .query(
              "SELECT version, enabled, json_extract(manifest_json, '$.configJsonSchema.properties.retries.minimum') as minRetries FROM plugins WHERE id = 'probe'",
            )
            .get() as { version: string; enabled: number; minRetries: number | null } | null;
          db.close();
          expect(row).toEqual({ version: "1.0.0", enabled: 0, minRetries: 0 });
          expect(() =>
            k2.pluginManager.setConfig("probe", "global", "", { retries: -1 }),
          ).toThrow();
          await expect(k2.pluginManager.enablePlugin("probe")).rejects.toThrow();
          expect(existsSync(log)).toBe(false);
        } finally {
          await k2.shutdown();
        }
      }

      // Part B: disabled provider with conflicting provides or missing standalone JS preserves topology
      for (const mode of [
        "standalone",
        "standalone-hint",
        "conflict-version",
        "conflict-hint",
        "conflict-reversed",
      ] as const) {
        const sub = join(dir, `prov-${mode}`);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const log = join(sub, "entered.log");
        mkdirSync(pluginsDir, { recursive: true });

        const provider = {
          ...makeManifest("provider"),
          provides: ["svc"],
          contributes: { mcpTools: ["demo"] },
        };
        const provHint = { id: "provider", contributes: { mcpTools: ["demo"] } };
        const probe = {
          ...makeManifest("probe"),
          inject: { required: ["svc"], optional: [] as string[] },
          contributes: { mcpTools: ["demo"] },
        };

        writeFileSync(
          join(pluginsDir, "work.js"),
          `import { writeFileSync as w } from "node:fs"; export default { manifest: ${JSON.stringify(probe)}, setup(ctx) { w(${JSON.stringify(log)}, ctx.manifest.version); } };`,
        );
        writeFileSync(
          join(pluginsDir, "work.plugin.json"),
          JSON.stringify({ id: "probe", contributes: { mcpTools: ["demo"] } }),
        );

        const provDir = join(pluginsDir, "provider");
        if (mode.startsWith("standalone")) {
          writeFileSync(
            join(pluginsDir, "provider.js"),
            `export default { manifest: ${JSON.stringify(provider)}, setup(ctx) { ctx.provide("svc", 42); } };`,
          );
          writeFileSync(
            join(pluginsDir, "provider.plugin.json"),
            JSON.stringify(mode.endsWith("hint") ? provHint : provider),
          );
        } else {
          mkdirSync(provDir, { recursive: true });
          writeFileSync(
            join(provDir, "index.js"),
            `export default { manifest: ${JSON.stringify(provider)}, setup(ctx) { ctx.provide("svc", 42); } };`,
          );
          writeFileSync(join(provDir, "plugin.json"), JSON.stringify(provider));
        }

        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k1.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(true);
        } finally {
          await k1.shutdown();
        }
        expect((await execCli(["plugin", "disable", "provider", "--data-dir", dataDir])).code).toBe(
          0,
        );
        rmSync(log, { force: true });

        if (mode.startsWith("standalone")) {
          renameSync(join(pluginsDir, "provider.js"), join(sub, "hold.js"));
        } else {
          const stale = { ...provider, version: "0.9.0", provides: [] as string[] };
          writeFileSync(
            join(provDir, "package.json"),
            JSON.stringify({
              agentx: mode.endsWith("hint")
                ? { ...provHint, version: "1.0.0" }
                : mode.endsWith("reversed")
                  ? stale
                  : provider,
            }),
          );
          writeFileSync(
            join(provDir, "plugin.json"),
            JSON.stringify(mode.endsWith("reversed") ? provider : stale),
          );
        }

        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          const startRes = await k2.start();
          expect(existsSync(log)).toBe(false);
          expect(startRes.failed.map((f) => f.id)).toContain("probe");
          const info = k2.pluginManager.getPlugin("provider");
          expect(info).not.toBeNull();
          expect(info?.provides).toContain("svc");
        } finally {
          await k2.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R11 P1 #3: local plugins carrying SDK lazy resolvers keep their inner resolver across disabled online enable and compat loadLocalDirectoryPlugins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r11-p1-3-"));
    try {
      const sdkEntry = resolve(REPO_ROOT, "packages/plugin-sdk/src/index.ts");
      const { loadLocalDirectoryPlugins } = await import("../src/local-plugins.ts");
      const { getLazyPluginMetadata } = await import("@agentx/plugin-sdk");

      const modes = [
        "eager",
        "lazy",
        "lazy-hint",
        "eager-missing",
        "lazy-missing",
        "file",
        "file-lazy",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const dataDir = join(sub, "data");
        const dbPath = join(dataDir, "agentx.db");
        const pluginsDir = join(dataDir, "plugins");
        const log = join(sub, "entered.log");
        mkdirSync(pluginsDir, { recursive: true });

        const m = {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [] as string[],
          inject: { required: [] as string[], optional: [] as string[] },
          permissions: [] as string[],
          contributes: { mcpTools: ["demo"] },
        };
        const isMissing = mode.includes("missing");
        const v2 = {
          ...m,
          version: "2.0.0",
          inject: { required: isMissing ? ["absent"] : [], optional: [] as string[] },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
        };

        const jsPath = mode.startsWith("file")
          ? join(pluginsDir, "work.ts")
          : join(pluginsDir, "probe", "index.ts");
        const declPath = mode.startsWith("file")
          ? join(pluginsDir, "work.plugin.json")
          : join(pluginsDir, "probe", "plugin.json");
        mkdirSync(resolve(jsPath, ".."), { recursive: true });
        writeFileSync(
          declPath,
          JSON.stringify(mode.includes("hint") ? { id: m.id, contributes: m.contributes } : m),
        );
        writeFileSync(
          jsPath,
          [
            `import { attachLazyPluginResolver as lazy } from ${JSON.stringify(sdkEntry)};`,
            'import { appendFileSync as w } from "node:fs";',
            `const log = ${JSON.stringify(log)};`,
            `export default lazy({ manifest: ${JSON.stringify(m)}, setup() { w(log, "STUB "); } }, async () => { w(log, "resolve "); return { manifest: ${JSON.stringify(v2)}, setup() { w(log, "real "); } }; });`,
          ].join("\n"),
        );

        // Verify loadLocalDirectoryPlugins compat preserves inner resolver even when eager
        if (mode === "eager") {
          const compatDefs = await loadLocalDirectoryPlugins(pluginsDir);
          expect(compatDefs).toHaveLength(1);
          expect(
            compatDefs[0] && getLazyPluginMetadata(compatDefs[0])?.resolveDefinition,
          ).toBeFunction();
        }

        const k1 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          await k1.start();
          expect(readFileSync(log, "utf8").trim()).toBe(isMissing ? "resolve" : "resolve real");
        } finally {
          await k1.shutdown();
        }

        if (!mode.includes("lazy")) continue;

        expect((await execCli(["plugin", "disable", "probe", "--data-dir", dataDir])).code).toBe(0);
        rmSync(log, { force: true });

        const k2 = await assembleAgentX({ dbPath, dataDir, pluginsDir });
        try {
          expect((await k2.start()).failed).toEqual([]);
          expect(existsSync(log)).toBe(false);

          if (isMissing) {
            await expect(k2.pluginManager.enablePlugin("probe")).rejects.toThrow(/absent/);
            expect(readFileSync(log, "utf8").trim()).toBe("resolve");
          } else {
            const info = await k2.pluginManager.enablePlugin("probe");
            expect(info.state).toBe("active");
            expect(info.enabled).toBe(true);
            expect(readFileSync(log, "utf8").trim()).toBe("resolve real");
          }

          expect(() =>
            k2.pluginManager.setConfig("probe", "global", "", { retries: -1 }),
          ).toThrow();
        } finally {
          await k2.shutdown();
        }

        const db = new Database(dbPath, { readonly: true });
        const row = db.query("SELECT version, enabled FROM plugins WHERE id = 'probe'").get() as {
          version: string;
          enabled: number;
        } | null;
        const cfgs = db
          .query("SELECT config_json FROM plugin_configs WHERE plugin_id = 'probe'")
          .all();
        db.close();
        expect(row).toEqual({ version: "2.0.0", enabled: isMissing ? 0 : 1 });
        expect(cfgs).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R11 P1 #4 & P2 #1: explicit lazy reload commits atomically after full resolution and rolls back core/kernel state when SQLite rejects persistence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-cli-r11-p1-4-"));
    try {
      const { attachLazyPluginMetadata } = await import("@agentx/plugin-sdk");
      const modes = [
        "direct",
        "error",
        "replace-error",
        "replace-cancel",
        "replace-cycle",
        "dbfail",
        "db-chain",
      ] as const;

      for (const mode of modes) {
        const sub = join(dir, mode);
        const work = join(sub, "plugins", "work");
        const dbPath = join(sub, "db.sqlite");
        mkdirSync(work, { recursive: true });

        const m = PluginManifestSchema.parse({
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: [], optional: [] },
          permissions: [],
          contributes: { mcpTools: ["demo"] },
          entry: { web: "web.js" },
          configJsonSchema: {
            type: "object",
            properties: { retries: { type: "integer", minimum: 0 } },
          },
        });
        const v2 = PluginManifestSchema.parse({
          ...m,
          version: "2.0.0",
          entry: undefined,
          configJsonSchema: undefined,
        });
        const v3 = PluginManifestSchema.parse({
          ...m,
          version: "3.0.0",
          entry: undefined,
        });

        const executed: string[] = [];
        const calls: string[] = [];
        const finalDef: PluginDefinition<unknown> = {
          manifest: { ...v3, configJsonSchema: undefined },
          setup() {
            executed.push("real");
          },
        };
        const makeNode = (
          next: (signal: AbortSignal) => Promise<PluginDefinition<unknown> | null>,
          n = 2,
        ): PluginDefinition<unknown> =>
          attachLazyPluginMetadata(
            {
              manifest: { ...v2, version: `${n}.0.0` },
              setup() {
                executed.push("stub");
              },
            },
            { resolveDefinition: next },
          );

        const entered = Promise.withResolvers<void>();
        let second = false;
        const step = async (signal: AbortSignal): Promise<PluginDefinition<unknown>> => {
          calls.push("inner");
          entered.resolve();
          if (mode.endsWith("error") && !second) throw new Error("unavailable");
          if (mode.endsWith("cancel") && !second) {
            await new Promise<void>((r) =>
              signal.addEventListener("abort", () => r(), { once: true }),
            );
          }
          return finalDef;
        };
        const cycle = async (): Promise<PluginDefinition<unknown>> => {
          calls.push("cycle");
          return makeNode(cycle);
        };
        const first = async (): Promise<PluginDefinition<unknown>> => {
          calls.push("outer");
          if (second) {
            return {
              ...finalDef,
              manifest: { ...v3, version: "4.0.0" },
            };
          }
          if (mode === "dbfail") return finalDef;
          if (mode === "replace-cycle") return makeNode(cycle);
          return makeNode(step);
        };

        writeFileSync(join(work, "web.js"), "export const v=1");
        const k = createKernel({ dbPath });
        const pm = k.pluginManager;
        try {
          const isExplicit = mode.startsWith("replace-");
          pm.registerPlugin(
            {
              manifest: m,
              setup() {
                executed.push("initial");
              },
            },
            {
              source: "local",
              pluginDir: work,
              resolveDefinition: isExplicit ? undefined : first,
            },
          );
          pm.syncWithDatabase();

          const triggerConn = new Database(dbPath);
          if (mode.startsWith("db")) {
            triggerConn.exec(
              "CREATE TRIGGER reject_final BEFORE UPDATE ON plugins WHEN NEW.id='probe' AND NEW.version='3.0.0' BEGIN SELECT RAISE(ABORT, 'test rejection'); END;",
            );
          }
          if (isExplicit) await k.start();
          const starting = isExplicit ? k.engine.reloadPlugin("probe", makeNode(first)) : k.start();
          const observed = starting.catch(() => undefined);
          if (mode.endsWith("cancel")) {
            await Promise.race([entered.promise, observed]);
            await k.engine.stopPlugin("probe");
          }
          await observed;
          if (mode.startsWith("db")) triggerConn.exec("DROP TRIGGER reject_final");
          triggerConn.close();

          const { token } = await k.auth.setupAdmin({
            setupToken: k.auth.setupToken,
            username: "alice",
            displayName: "Alice",
            password: "password123",
            orgName: "Primary",
          });

          const assertSnap = async (tag: "" | "-retry") => {
            const active = mode === "direct" || Boolean(tag);
            const expectedState = active
              ? "active"
              : mode.endsWith("cancel")
                ? "stopped"
                : "failed";
            const expectedVer = mode === "direct" ? "3.0.0" : active ? "4.0.0" : "1.0.0";

            const info = pm.getPlugin("probe");
            expect(info?.version).toBe(expectedVer);
            expect(info?.state).toBe(expectedState);

            const db = new Database(dbPath, { readonly: true });
            const dbRow = db.query("SELECT version FROM plugins WHERE id = 'probe'").get() as {
              version: string;
            } | null;
            const persisted = db
              .query("SELECT config_json FROM plugin_configs WHERE plugin_id = 'probe'")
              .all();
            db.close();
            expect(dbRow?.version).toBe(expectedVer);

            const http = await k.httpApp.request("/api/plugins/probe/web/entry.js", {
              headers: { authorization: `Bearer ${token}` },
            });
            expect(http.status).toBe(404);
            expect(executed).not.toContain("stub");
            if (mode !== "direct") {
              expect(() => pm.setConfig("probe", "global", "", { retries: -1 })).toThrow();
              expect(persisted).toEqual([]);
            }
            if (tag) {
              expect(calls.filter((c) => c === "outer").length).toBe(2);
              expect(executed).toContain("real");
            }
          };

          await assertSnap("");
          if (mode !== "direct") {
            second = true;
            await pm.enablePlugin("probe").catch(() => undefined);
            await assertSnap("-retry");
            entered.resolve();
          }
        } finally {
          await k.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
