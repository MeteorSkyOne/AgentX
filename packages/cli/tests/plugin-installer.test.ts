import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assembleAgentX, runCli } from "../src/cli.ts";
import { classifyPluginSource, pluginIdToDirName } from "../src/plugin-installer.ts";

const EXAMPLE_PY_DIR = resolve(import.meta.dir, "../../../plugins/example-python-hello");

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
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${code}): ${stderr}`);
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
});
