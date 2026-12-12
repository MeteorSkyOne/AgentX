import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkspaceFilesClient,
  registerWorkspaceFilesWebPlugin,
} from "@agentx/plugin-workspace-files/web";
import { useSlotStore } from "@agentx/web-core";
import { assembleAgentX } from "../src/cli.ts";

describe("M2 Batch 4a: Kernel + @agentx/plugin-workspace-files full-stack integration (TDD)", () => {
  test("serves typed Hono RPC over live HTTP with strict org isolation, git, search, reloadPlugin, and UI slot registration", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agentx-cli-wsfiles-"));
    const wsDir = join(tmp, "repo");
    mkdirSync(join(wsDir, "src"), { recursive: true });
    writeFileSync(join(wsDir, "src", "index.ts"), "export const greeting = 'hello v2';\n");

    const gitInit = Bun.spawnSync(["git", "init", "-b", "main"], { cwd: wsDir });
    expect(gitInit.exitCode).toBe(0);
    Bun.spawnSync(["git", "add", "."], { cwd: wsDir });
    Bun.spawnSync(["git", "commit", "-m", "init"], {
      cwd: wsDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Alice",
        GIT_AUTHOR_EMAIL: "alice@example.com",
        GIT_COMMITTER_NAME: "Alice",
        GIT_COMMITTER_EMAIL: "alice@example.com",
      },
    });

    const kernel = await assembleAgentX({ dbPath: ":memory:", setupToken: "wsfiles-tok" });
    try {
      const started = await kernel.start();
      expect(started.failed).toEqual([]);
      const server = kernel.listen(0);
      const baseUrl = `http://127.0.0.1:${server.port}/api/plugins/workspace-files`;

      // Org A admin
      const {
        user: alice,
        org: orgA,
        token: tokenA,
      } = await kernel.auth.setupAdmin({
        setupToken: "wsfiles-tok",
        username: "alice",
        displayName: "Alice",
        password: "password123",
      });
      // Org B isolated user
      const now = Date.now();
      const orgBId = "org_b_wsfiles";
      const userBId = "usr_b_wsfiles";
      kernel.db.sqlite.run(
        "INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        [orgBId, "Org B", now, now],
      );
      const hashB = await Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });
      kernel.db.sqlite.run(
        "INSERT INTO users (id, username, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        [userBId, "bob", "Bob", hashB, now, now],
      );
      kernel.db.sqlite.run(
        "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
        [orgBId, userBId, "owner", now],
      );
      const loginB = await kernel.auth.login("bob", "password123");
      const tokenB = loginB.token;

      const ws = kernel.chat.createWorkspace({
        orgId: orgA.id,
        name: "Repo WS",
        path: wsDir,
        createdBy: alice.id,
      });
      const prj = kernel.chat.createProject({
        orgId: orgA.id,
        name: "Repo Prj",
        workspaceId: ws.id,
        createdBy: alice.id,
      });

      const clientA = createWorkspaceFilesClient(baseUrl, tokenA);
      const clientB = createWorkspaceFilesClient(baseUrl, tokenB);

      // 1. Project workspace lookup + cross-org 403
      const prjResA = await clientA.projects[":projectId"].workspace.$get({
        param: { projectId: prj.id },
      });
      expect(prjResA.status).toBe(200);
      expect((await prjResA.json()).workspace.id).toBe(ws.id);

      const prjResB = await clientB.projects[":projectId"].workspace.$get({
        param: { projectId: prj.id },
      });
      expect(prjResB.status).toBe(403);

      const treeResB = await clientB.workspaces[":workspaceId"].tree.$get({
        param: { workspaceId: ws.id },
        query: {},
      });
      expect(treeResB.status).toBe(403);

      // 2. Typed Hono RPC tree + file read + edit + search + git status/diff/history
      const fileRes = await clientA.workspaces[":workspaceId"].files.$get({
        param: { workspaceId: ws.id },
        query: { path: "src/index.ts" },
      });
      expect(fileRes.status).toBe(200);
      expect((await fileRes.json()).content).toContain("hello v2");

      const putRes = await clientA.workspaces[":workspaceId"].files.$put({
        param: { workspaceId: ws.id },
        json: { path: "src/index.ts", content: "export const greeting = 'updated via rpc';\n" },
      });
      expect(putRes.status).toBe(200);
      expect(readFileSync(join(wsDir, "src", "index.ts"), "utf8")).toContain("updated via rpc");

      const searchRes = await clientA.workspaces[":workspaceId"].search.$get({
        param: { workspaceId: ws.id },
        query: { q: "updated via rpc", mode: "content" },
      });
      expect(searchRes.status).toBe(200);
      expect((await searchRes.json()).results[0]?.path).toBe("src/index.ts");

      const gitStatusRes = await clientA.workspaces[":workspaceId"].git.status.$get({
        param: { workspaceId: ws.id },
      });
      expect(gitStatusRes.status).toBe(200);
      const gitStatus = await gitStatusRes.json();
      expect(gitStatus.isGitRepo).toBe(true);
      expect(gitStatus.unstaged.map((u) => u.path)).toEqual(["src/index.ts"]);

      const gitDiffRes = await clientA.workspaces[":workspaceId"].git.diff.$get({
        param: { workspaceId: ws.id },
        query: { path: "src/index.ts" },
      });
      expect(gitDiffRes.status).toBe(200);
      expect((await gitDiffRes.json()).diff).toContain(
        "+export const greeting = 'updated via rpc';",
      );

      // 3. Hot reload plugin -> cleanly re-mounts without leaks
      await kernel.engine.reloadPlugin("@agentx/plugin-workspace-files");
      const afterReload = await clientA.workspaces[":workspaceId"].tree.$get({
        param: { workspaceId: ws.id },
        query: {},
      });
      expect(afterReload.status).toBe(200);

      // 4. Web UI Slot registration + LIFO unmount
      useSlotStore.getState().clear();
      const disposeSlot = registerWorkspaceFilesWebPlugin({
        registerSlot: (slotId, entry) => useSlotStore.getState().register(slotId, entry),
      });
      expect(
        useSlotStore
          .getState()
          .getSlot("nav.projectViews")
          .some((e) => e.id === "workspace-files"),
      ).toBe(true);
      await disposeSlot();
      expect(
        useSlotStore
          .getState()
          .getSlot("nav.projectViews")
          .some((e) => e.id === "workspace-files"),
      ).toBe(false);
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
