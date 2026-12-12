import { describe, expect, test } from "bun:test";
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
import { join } from "node:path";
import type {
  AuthServiceContract,
  ChatServiceContract,
  Organization,
  Project,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import type {
  WorkspaceFileResponse,
  WorkspaceGitDiffResponse,
  WorkspaceGitHistoryResponse,
  WorkspaceGitStatusResponse,
  WorkspaceSearchResponse,
  WorkspaceTreeResponse,
} from "../src/schema.ts";
import { workspaceFilesPlugin } from "../src/server/index.ts";

function gitExec(cwd: string, args: string[]): void {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
}

describe("@agentx/plugin-workspace-files (North Star #1 TDD)", () => {
  test("supports full tree/file CRUD, search, security boundaries (symlink/prefix/FIFO/413), git isolation, org auth, and LIFO unmount", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-wsfiles-test-"));
    const wsDir = join(base, "ws");
    const siblingDir = join(base, "ws-secret");
    const nonGitDir = join(base, "plain-ws");
    const parentGitRepo = join(base, "parent-repo");
    const subWsDir = join(parentGitRepo, "sub-workspace");

    mkdirSync(join(wsDir, "src"), { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(subWsDir, { recursive: true });

    const outsideSecret = join(siblingDir, "secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET_SIBLING_DATA\n");
    writeFileSync(join(wsDir, "README.md"), "# Hello AgentX\nsearchable needle line\n");
    writeFileSync(join(wsDir, ".hidden"), "secret-hidden\n");
    writeFileSync(join(wsDir, "src", "app.ts"), "export const answer = 42;\n// NEEDLE here\n");
    writeFileSync(join(wsDir, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    symlinkSync(outsideSecret, join(wsDir, "escape.txt"));
    symlinkSync(siblingDir, join(wsDir, "escape-dir"));
    writeFileSync(join(nonGitDir, "note.txt"), "plain\n");

    // Initialize wsDir as a real git repo
    gitExec(wsDir, ["init", "-b", "main"]);
    gitExec(wsDir, ["add", "README.md", "src/app.ts"]);
    gitExec(wsDir, ["commit", "-m", "initial commit"]);
    // Modify README.md unstaged, add staged file, add untracked file
    writeFileSync(join(wsDir, "README.md"), "# Hello AgentX v2\nsearchable needle line\n");
    writeFileSync(join(wsDir, "staged.txt"), "staged content\n");
    gitExec(wsDir, ["add", "staged.txt"]);
    writeFileSync(join(wsDir, "untracked.txt"), "untracked content\n");

    // Initialize parentGitRepo where sub-workspace is a subdirectory (must NOT leak sibling repo files!)
    writeFileSync(join(parentGitRepo, "outer-secret.txt"), "OUTER_REPO_SECRET\n");
    writeFileSync(join(subWsDir, "inside.txt"), "INSIDE_SUB_WS\n");
    gitExec(parentGitRepo, ["init", "-b", "main"]);
    gitExec(parentGitRepo, ["add", "."]);
    gitExec(parentGitRepo, ["commit", "-m", "parent repo init"]);
    writeFileSync(join(parentGitRepo, "outer-secret.txt"), "OUTER_MODIFIED_SECRET\n");
    writeFileSync(join(subWsDir, "inside.txt"), "INSIDE_MODIFIED\n");

    const now = Date.now();
    const orgA: Organization = { id: "org_a", name: "Org A", createdAt: now, updatedAt: now };
    const orgB: Organization = { id: "org_b", name: "Org B", createdAt: now, updatedAt: now };
    const userA: User = {
      id: "usr_a",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const userB: User = {
      id: "usr_b",
      username: "bob",
      displayName: "Bob",
      createdAt: now,
      updatedAt: now,
    };

    const workspaces = new Map<string, Workspace>([
      [
        "ws_a",
        {
          id: "ws_a",
          orgId: orgA.id,
          type: "local",
          name: "WS A",
          path: wsDir,
          config: {},
          createdBy: userA.id,
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        "ws_plain",
        {
          id: "ws_plain",
          orgId: orgA.id,
          type: "local",
          name: "Plain",
          path: nonGitDir,
          config: {},
          createdBy: userA.id,
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        "ws_sub",
        {
          id: "ws_sub",
          orgId: orgA.id,
          type: "local",
          name: "Sub",
          path: subWsDir,
          config: {},
          createdBy: userA.id,
          createdAt: now,
          updatedAt: now,
        },
      ],
    ]);

    const projects = new Map<string, Project>([
      [
        "prj_a",
        {
          id: "prj_a",
          orgId: orgA.id,
          name: "Project A",
          workspaceId: "ws_a",
          createdBy: userA.id,
          createdAt: now,
          updatedAt: now,
        },
      ],
    ]);

    const authSvc: AuthServiceContract = {
      isOrgMember: (uid, oid) =>
        (uid === userA.id && oid === orgA.id) || (uid === userB.id && oid === orgB.id),
      listOrganizationsForUser: (uid) => (uid === userA.id ? [orgA] : [orgB]),
    };

    const chatSvc: ChatServiceContract = {
      getWorkspace: (id) => workspaces.get(id) ?? null,
      listWorkspaces: (oid) => Array.from(workspaces.values()).filter((w) => w.orgId === oid),
      getProject: (id) => projects.get(id) ?? null,
      listProjects: (oid) => Array.from(projects.values()).filter((p) => p.orgId === oid),
      getChannel: () => null,
      listChannels: () => [],
      getThread: () => null,
      listThreads: () => [],
      resolveConversationOrgId: () => null,
      resolveConversationProject: () => null,
    };

    const host = createTestHost();
    host.engine.provideHostService("auth", authSvc);
    host.engine.provideHostService("chat", chatSvc);
    host.engine.register(workspaceFilesPlugin);

    // Mount dispatcher with simple header-based user auth middleware
    const app = new Hono();
    app.route(
      "/api/plugins",
      host.routers.createDispatcher(async (c, next) => {
        const who = c.req.header("x-test-user");
        if (who === "alice") {
          (c as unknown as { set: (k: string, v: unknown) => void }).set("user", userA);
          await next();
          return;
        }
        if (who === "bob") {
          (c as unknown as { set: (k: string, v: unknown) => void }).set("user", userB);
          await next();
          return;
        }
        return c.json({ error: "unauthorized" }, 401);
      }),
    );

    const aliceHeaders = { "x-test-user": "alice", "content-type": "application/json" };
    const bobHeaders = { "x-test-user": "bob", "content-type": "application/json" };

    try {
      await host.engine.startAll();

      // 1. Auth & cross-org isolation
      expect((await app.request("/api/plugins/workspace-files/workspaces/ws_a/tree")).status).toBe(
        401,
      );
      expect(
        (
          await app.request("/api/plugins/workspace-files/workspaces/ws_a/tree", {
            headers: bobHeaders,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/api/plugins/workspace-files/projects/prj_a/workspace", {
            headers: bobHeaders,
          })
        ).status,
      ).toBe(403);

      const prjWsRes = await app.request("/api/plugins/workspace-files/projects/prj_a/workspace", {
        headers: aliceHeaders,
      });
      expect(prjWsRes.status).toBe(200);
      expect(((await prjWsRes.json()) as { workspace: { id: string } }).workspace.id).toBe("ws_a");

      // 2. Tree listing (default hides dot files, includeHidden=true shows them, dirs sorted first)
      const treeRes = await app.request("/api/plugins/workspace-files/workspaces/ws_a/tree", {
        headers: aliceHeaders,
      });
      expect(treeRes.status).toBe(200);
      const tree = (await treeRes.json()) as WorkspaceTreeResponse;
      expect(tree.entries[0]?.name).toBe("src");
      expect(tree.entries[0]?.type).toBe("directory");
      expect(tree.entries.some((e) => e.name === ".hidden")).toBe(false);

      const hiddenTreeRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/tree?includeHidden=true",
        { headers: aliceHeaders },
      );
      const hiddenTree = (await hiddenTreeRes.json()) as WorkspaceTreeResponse;
      expect(hiddenTree.entries.some((e) => e.name === ".hidden")).toBe(true);

      // 3. Read text & binary files
      const readmeRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/files?path=README.md",
        { headers: aliceHeaders },
      );
      expect(readmeRes.status).toBe(200);
      const readme = (await readmeRes.json()) as WorkspaceFileResponse;
      expect(readme.isBinary).toBe(false);
      expect(readme.content).toContain("Hello AgentX v2");

      const binRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/files?path=bin.dat",
        { headers: aliceHeaders },
      );
      expect(binRes.status).toBe(200);
      const bin = (await binRes.json()) as WorkspaceFileResponse;
      expect(bin.isBinary).toBe(true);
      expect(bin.content).toBe("");

      // 4. Hard path & symlink & FIFO security boundaries
      for (const bad of [
        "../ws-secret/secret.txt",
        "/etc/passwd",
        "escape.txt",
        "escape-dir/secret.txt",
      ]) {
        const res = await app.request(
          `/api/plugins/workspace-files/workspaces/ws_a/files?path=${encodeURIComponent(bad)}`,
          { headers: aliceHeaders },
        );
        expect(res.status).toBe(403);
        expect(await res.text()).not.toContain("TOP_SECRET_SIBLING_DATA");
      }
      // Directory tree through escaping symlink blocked
      expect(
        (
          await app.request("/api/plugins/workspace-files/workspaces/ws_a/tree?path=escape-dir", {
            headers: aliceHeaders,
          })
        ).status,
      ).toBe(403);
      // Writing through escaping symlink or symlinked parent blocked & outside file untouched
      expect(
        (
          await app.request("/api/plugins/workspace-files/workspaces/ws_a/files", {
            method: "PUT",
            headers: aliceHeaders,
            body: JSON.stringify({ path: "escape.txt", content: "OVERWRITTEN" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/api/plugins/workspace-files/workspaces/ws_a/files", {
            method: "PUT",
            headers: aliceHeaders,
            body: JSON.stringify({ path: "escape-dir/pwned.txt", content: "PWNED" }),
          })
        ).status,
      ).toBe(403);
      expect(readFileSync(outsideSecret, "utf8")).toBe("TOP_SECRET_SIBLING_DATA\n");
      expect(existsSync(join(siblingDir, "pwned.txt"))).toBe(false);

      // FIFO inside workspace fails immediately without hanging event loop!
      const fifoPath = join(wsDir, "pipe.fifo");
      const mkfifo = Bun.spawnSync(["mkfifo", fifoPath]);
      if (mkfifo.exitCode === 0) {
        const t0 = Date.now();
        const fifoRes = await app.request(
          "/api/plugins/workspace-files/workspaces/ws_a/files?path=pipe.fifo",
          { headers: aliceHeaders },
        );
        expect(fifoRes.status).toBe(403);
        expect(Date.now() - t0).toBeLessThan(300);
      }

      // Deleting escaping symlink deletes ONLY the symlink, NOT the outside secret!
      const delLinkRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/entries?path=escape.txt",
        { method: "DELETE", headers: aliceHeaders },
      );
      expect(delLinkRes.status).toBe(200);
      expect(existsSync(join(wsDir, "escape.txt"))).toBe(false);
      expect(readFileSync(outsideSecret, "utf8")).toBe("TOP_SECRET_SIBLING_DATA\n");

      // 5. Write / Create / Move / Delete + 413 guard (never creates parent dirs on oversize write)
      const oversizeRes = await app.request("/api/plugins/workspace-files/workspaces/ws_a/files", {
        method: "PUT",
        headers: aliceHeaders,
        body: JSON.stringify({
          path: "oversize-dir/huge.txt",
          content: "x".repeat(2 * 1024 * 1024 + 10),
        }),
      });
      expect(oversizeRes.status).toBe(413);
      expect(existsSync(join(wsDir, "oversize-dir"))).toBe(false);

      const createDirRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/entries",
        {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({ path: "docs", type: "directory" }),
        },
      );
      expect(createDirRes.status).toBe(201);
      // Duplicate create -> 409
      expect(
        (
          await app.request("/api/plugins/workspace-files/workspaces/ws_a/entries", {
            method: "POST",
            headers: aliceHeaders,
            body: JSON.stringify({ path: "docs", type: "directory" }),
          })
        ).status,
      ).toBe(409);

      const createFileRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/entries",
        {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({ path: "docs/guide.md", type: "file", content: "v1" }),
        },
      );
      expect(createFileRes.status).toBe(201);

      // Update file via PUT
      const putRes = await app.request("/api/plugins/workspace-files/workspaces/ws_a/files", {
        method: "PUT",
        headers: aliceHeaders,
        body: JSON.stringify({ path: "docs/guide.md", content: "v2 updated" }),
      });
      expect(putRes.status).toBe(200);
      expect(readFileSync(join(wsDir, "docs", "guide.md"), "utf8")).toBe("v2 updated");

      // Move file & forbid moving dir into itself
      expect(
        (
          await app.request("/api/plugins/workspace-files/workspaces/ws_a/entries", {
            method: "PATCH",
            headers: aliceHeaders,
            body: JSON.stringify({ fromPath: "docs", toPath: "docs/sub" }),
          })
        ).status,
      ).toBe(400);

      const moveRes = await app.request("/api/plugins/workspace-files/workspaces/ws_a/entries", {
        method: "PATCH",
        headers: aliceHeaders,
        body: JSON.stringify({ fromPath: "docs/guide.md", toPath: "docs/manual.md" }),
      });
      expect(moveRes.status).toBe(200);
      expect(existsSync(join(wsDir, "docs", "manual.md"))).toBe(true);

      // Non-empty directory delete requires recursive=true
      expect(
        (
          await app.request("/api/plugins/workspace-files/workspaces/ws_a/entries?path=docs", {
            method: "DELETE",
            headers: aliceHeaders,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await app.request(
            "/api/plugins/workspace-files/workspaces/ws_a/entries?path=docs&recursive=true",
            { method: "DELETE", headers: aliceHeaders },
          )
        ).status,
      ).toBe(200);
      expect(existsSync(join(wsDir, "docs"))).toBe(false);

      // 6. Search (content + files + regex + skips escaping symlinks & binary)
      const searchContentRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/search?q=needle&mode=content",
        { headers: aliceHeaders },
      );
      expect(searchContentRes.status).toBe(200);
      const searchContent = (await searchContentRes.json()) as WorkspaceSearchResponse;
      expect(searchContent.results.map((r) => r.path).sort()).toEqual(["README.md", "src/app.ts"]);

      const searchSecretRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/search?q=TOP_SECRET&mode=content",
        { headers: aliceHeaders },
      );
      expect(((await searchSecretRes.json()) as WorkspaceSearchResponse).results).toEqual([]);

      const searchFilesRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/search?q=app\\.ts$&mode=files&regex=true",
        { headers: aliceHeaders },
      );
      expect(
        ((await searchFilesRes.json()) as WorkspaceSearchResponse).results.map((r) => r.path),
      ).toEqual(["src/app.ts"]);

      expect(
        (
          await app.request(
            "/api/plugins/workspace-files/workspaces/ws_a/search?q=[unclosed&regex=true",
            { headers: aliceHeaders },
          )
        ).status,
      ).toBe(400);

      // 7. Git status / diff / history + non-git graceful + parent-repo subdir isolation + flag injection rejection
      const gitStatusRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/git/status",
        { headers: aliceHeaders },
      );
      expect(gitStatusRes.status).toBe(200);
      const gitStatus = (await gitStatusRes.json()) as WorkspaceGitStatusResponse;
      expect(gitStatus.isGitRepo).toBe(true);
      expect(gitStatus.branch).toBe("main");
      expect(gitStatus.staged.map((f) => f.path)).toEqual(["staged.txt"]);
      expect(gitStatus.unstaged.map((f) => f.path)).toEqual(["README.md"]);
      expect(gitStatus.untracked).toContain("untracked.txt");

      const diffRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/git/diff?path=README.md",
        { headers: aliceHeaders },
      );
      expect(diffRes.status).toBe(200);
      const diff = (await diffRes.json()) as WorkspaceGitDiffResponse;
      expect(diff.diff).toContain("+");
      expect(diff.diff).toContain("Hello AgentX v2");

      const stagedDiffRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/git/diff?staged=true",
        { headers: aliceHeaders },
      );
      expect(((await stagedDiffRes.json()) as WorkspaceGitDiffResponse).diff).toContain(
        "staged content",
      );

      const histRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/git/history?limit=10",
        { headers: aliceHeaders },
      );
      expect(histRes.status).toBe(200);
      const hist = (await histRes.json()) as WorkspaceGitHistoryResponse;
      expect(hist.isGitRepo).toBe(true);
      expect(hist.commits[0]?.subject).toBe("initial commit");

      // Commit diff works & git option injection rejected with 400
      const commitHash = hist.commits[0]?.hash ?? "";
      const commitDiffRes = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_a/git/diff?commit=${encodeURIComponent(commitHash)}`,
        { headers: aliceHeaders },
      );
      expect(commitDiffRes.status).toBe(200);
      expect(((await commitDiffRes.json()) as WorkspaceGitDiffResponse).diff).toContain(
        "answer = 42",
      );

      expect(
        (
          await app.request(
            "/api/plugins/workspace-files/workspaces/ws_a/git/diff?commit=--upload-pack=evil",
            { headers: aliceHeaders },
          )
        ).status,
      ).toBe(400);

      // Non-git workspace gracefully returns isGitRepo: false
      const plainGitRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_plain/git/status",
        { headers: aliceHeaders },
      );
      expect(plainGitRes.status).toBe(200);
      expect(((await plainGitRes.json()) as WorkspaceGitStatusResponse).isGitRepo).toBe(false);

      // Subdirectory of a parent git repo MUST NOT leak sibling outer-secret.txt in status or diff!
      const subStatusRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_sub/git/status",
        { headers: aliceHeaders },
      );
      expect(subStatusRes.status).toBe(200);
      const subStatus = (await subStatusRes.json()) as WorkspaceGitStatusResponse;
      expect(subStatus.isGitRepo).toBe(true);
      expect(subStatus.unstaged.map((f) => f.path)).toEqual(["inside.txt"]);

      const subDiffRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_sub/git/diff",
        { headers: aliceHeaders },
      );
      expect(subDiffRes.status).toBe(200);
      const subDiff = (await subDiffRes.json()) as WorkspaceGitDiffResponse;
      expect(subDiff.diff).toContain("INSIDE_MODIFIED");
      expect(subDiff.diff).not.toContain("OUTER_MODIFIED_SECRET");
      expect(subDiff.diff).not.toContain("outer-secret.txt");

      // 8. LIFO stop cleans up route cleanly
      await host.engine.stopPlugin("@agentx/plugin-workspace-files");
      expect(
        (
          await app.request("/api/plugins/workspace-files/workspaces/ws_a/tree", {
            headers: aliceHeaders,
          })
        ).status,
      ).toBe(404);
    } finally {
      await host.engine.shutdownAll().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });
});
