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
import { createWorkspaceFilesPlugin } from "../src/server/index.ts";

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
    host.register(createWorkspaceFilesPlugin({ preferRipgrep: false }));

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

      // --- In-workspace symlinks (allowed) vs escaping/broken symlinks (strictly blocked) ---
      symlinkSync("README.md", join(wsDir, "CLAUDE.md"));
      symlinkSync("../README.md", join(wsDir, "src", "up-readme.md"));
      symlinkSync("src", join(wsDir, "src-link"));
      symlinkSync(outsideSecret, join(wsDir, "escape2.txt"));
      symlinkSync("escape2.txt", join(wsDir, "chained-escape.txt"));
      symlinkSync("../ws-secret/secret.txt", join(wsDir, "rel-escape.txt"));
      symlinkSync("does-not-exist.md", join(wsDir, "broken-link.md"));

      const symTreeRes = await app.request("/api/plugins/workspace-files/workspaces/ws_a/tree", {
        headers: aliceHeaders,
      });
      expect(symTreeRes.status).toBe(200);
      const symTree = (await symTreeRes.json()) as WorkspaceTreeResponse;
      const claudeEntry = symTree.entries.find((e) => e.name === "CLAUDE.md");
      const srcLinkEntry = symTree.entries.find((e) => e.name === "src-link");
      const escEntry = symTree.entries.find((e) => e.name === "escape2.txt");
      const escDirEntry = symTree.entries.find((e) => e.name === "escape-dir");
      const brokenEntry = symTree.entries.find((e) => e.name === "broken-link.md");
      expect(claudeEntry?.type).toBe("symlink");
      expect(claudeEntry?.targetType).toBe("file");
      expect(srcLinkEntry?.type).toBe("symlink");
      expect(srcLinkEntry?.targetType).toBe("directory");
      expect(srcLinkEntry?.hasChildren).toBe(true);
      // Escaping and broken symlinks MUST NOT expose targetType/hasChildren
      expect(escEntry?.targetType).toBeUndefined();
      expect(escDirEntry?.targetType).toBeUndefined();
      expect(escDirEntry?.hasChildren).toBeUndefined();
      expect(brokenEntry?.targetType).toBeUndefined();

      // Reading & downloading in-workspace file symlinks (direct + relative .. staying inside root)
      const readLinkRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/files?path=CLAUDE.md",
        { headers: aliceHeaders },
      );
      expect(readLinkRes.status).toBe(200);
      expect(((await readLinkRes.json()) as WorkspaceFileResponse).content).toContain(
        "Hello AgentX v2",
      );
      const readRelLinkRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/files?path=src/up-readme.md",
        { headers: aliceHeaders },
      );
      expect(readRelLinkRes.status).toBe(200);
      expect(((await readRelLinkRes.json()) as WorkspaceFileResponse).content).toContain(
        "Hello AgentX v2",
      );

      // Listing & reading through in-workspace directory symlink
      const linkDirTreeRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/tree?path=src-link",
        { headers: aliceHeaders },
      );
      expect(linkDirTreeRes.status).toBe(200);
      expect(
        ((await linkDirTreeRes.json()) as WorkspaceTreeResponse).entries.some(
          (e) => e.name === "app.ts",
        ),
      ).toBe(true);
      const linkDirFileRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_a/files?path=src-link/app.ts",
        { headers: aliceHeaders },
      );
      expect(linkDirFileRes.status).toBe(200);

      // Writing through in-workspace file symlink updates the canonical target inside workspace
      const saveLinkRes = await app.request("/api/plugins/workspace-files/workspaces/ws_a/files", {
        method: "PUT",
        headers: aliceHeaders,
        body: JSON.stringify({
          path: "CLAUDE.md",
          content: "# Hello AgentX v2\nsearchable needle line\n",
        }),
      });
      expect(saveLinkRes.status).toBe(200);
      expect(readFileSync(join(wsDir, "README.md"), "utf8")).toContain("Hello AgentX v2");

      // Chained escaping, relative escaping, and broken symlinks MUST all fail with 403 on read & write
      for (const badLink of [
        "escape2.txt",
        "chained-escape.txt",
        "rel-escape.txt",
        "broken-link.md",
      ]) {
        expect(
          (
            await app.request(
              `/api/plugins/workspace-files/workspaces/ws_a/files?path=${encodeURIComponent(badLink)}`,
              { headers: aliceHeaders },
            )
          ).status,
        ).toBe(403);
        expect(
          (
            await app.request("/api/plugins/workspace-files/workspaces/ws_a/files", {
              method: "PUT",
              headers: aliceHeaders,
              body: JSON.stringify({ path: badLink, content: "PWNED" }),
            })
          ).status,
        ).toBe(403);
      }
      expect(readFileSync(outsideSecret, "utf8")).toBe("TOP_SECRET_SIBLING_DATA\n");
      // Clean up temporary symlinks so subsequent git/search assertions see clean expectations
      rmSync(join(wsDir, "CLAUDE.md"));
      rmSync(join(wsDir, "src", "up-readme.md"));
      rmSync(join(wsDir, "src-link"));
      rmSync(join(wsDir, "escape2.txt"));
      rmSync(join(wsDir, "chained-escape.txt"));
      rmSync(join(wsDir, "rel-escape.txt"));
      rmSync(join(wsDir, "broken-link.md"));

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

  test("Batch 4a R1 regressions: whitespace filenames, strict UTF-8/BOM/CRLF preservation, time-sliced abortable search, and Git literal pathspecs", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-wsfiles-r1-"));
    const wsDir = join(base, "ws");
    const bigSearchDir = join(base, "big-search");
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(bigSearchDir, { recursive: true });

    // 1. P1 #2: Leading/trailing whitespace filenames alongside trimmed siblings
    writeFileSync(join(wsDir, "read.txt"), "PLAIN_READ");
    writeFileSync(join(wsDir, " read.txt"), "SPACED_READ");
    writeFileSync(join(wsDir, "write.txt"), "PLAIN_WRITE");
    writeFileSync(join(wsDir, " write.txt"), "SPACED_WRITE");
    writeFileSync(join(wsDir, "move.txt"), "PLAIN_MOVE");
    writeFileSync(join(wsDir, " move.txt"), "SPACED_MOVE");
    writeFileSync(join(wsDir, "delete.txt"), "PLAIN_DELETE");
    writeFileSync(join(wsDir, " delete.txt"), "SPACED_DELETE");

    // 2. P1 #3: UTF-8 BOM, Latin-1 (non-UTF-8), and CRLF files
    const bomBytes = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("bom-line1\n", "utf8")]);
    writeFileSync(join(wsDir, "bom.txt"), bomBytes);
    const latin1Bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Latin-1
    writeFileSync(join(wsDir, "latin1.txt"), latin1Bytes);
    const crlfBytes = Buffer.from("line1\r\nline2\r\n", "utf8");
    writeFileSync(join(wsDir, "crlf.txt"), crlfBytes);

    // 3. P2: Git literal pathspecs ([id].tsx vs i.tsx)
    mkdirSync(join(wsDir, "pages"), { recursive: true });
    gitExec(wsDir, ["init", "-b", "main"]);
    writeFileSync(join(wsDir, "pages", "i.tsx"), "export const index = 1;\n");
    gitExec(wsDir, ["add", "pages/i.tsx"]);
    gitExec(wsDir, ["commit", "-m", "index page"]);
    const iCommit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: wsDir })
      .stdout.toString()
      .trim();
    writeFileSync(join(wsDir, "pages", "[id].tsx"), "export const detail = 1;\n");
    gitExec(wsDir, ["add", "pages/[id].tsx"]);
    gitExec(wsDir, ["commit", "-m", "detail page"]);
    // Modify both unstaged
    writeFileSync(join(wsDir, "pages", "i.tsx"), "export const index = 2;\n");
    writeFileSync(join(wsDir, "pages", "[id].tsx"), "export const detail = 2;\n");

    // 4. P1 #4: Large multi-file corpus to verify time-sliced yielding & prompt cancellation
    const chunk = "ordinary log line without match here 0123456789\n".repeat(16_000); // ~736KB, 16k lines each
    for (let i = 0; i < 40; i++) {
      writeFileSync(join(bigSearchDir, `file-${String(i).padStart(3, "0")}.log`), chunk);
    }

    const now = Date.now();
    const orgA: Organization = { id: "org_r1", name: "Org R1", createdAt: now, updatedAt: now };
    const userA: User = {
      id: "usr_r1",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const workspaces = new Map<string, Workspace>([
      [
        "ws_r1",
        {
          id: "ws_r1",
          orgId: orgA.id,
          type: "local",
          name: "WS R1",
          path: wsDir,
          config: {},
          createdBy: userA.id,
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        "ws_big",
        {
          id: "ws_big",
          orgId: orgA.id,
          type: "local",
          name: "WS Big",
          path: bigSearchDir,
          config: {},
          createdBy: userA.id,
          createdAt: now,
          updatedAt: now,
        },
      ],
    ]);

    const authSvc: AuthServiceContract = {
      isOrgMember: (uid, oid) => uid === userA.id && oid === orgA.id,
      listOrganizationsForUser: () => [orgA],
    };
    const chatSvc: ChatServiceContract = {
      getWorkspace: (id) => workspaces.get(id) ?? null,
      listWorkspaces: () => Array.from(workspaces.values()),
      getProject: () => null,
      listProjects: () => [],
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
    host.register(createWorkspaceFilesPlugin({ preferRipgrep: false }));

    const app = new Hono();
    app.route(
      "/api/plugins",
      host.routers.createDispatcher(async (c, next) => {
        (c as unknown as { set: (k: string, v: unknown) => void }).set("user", userA);
        await next();
      }),
    );
    const headers = { "content-type": "application/json" };

    try {
      await host.engine.startAll();

      // --- P1 #2: Leading-space filenames must hit exact file, never trimmed sibling! ---
      const readSpaced = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_r1/files?path=${encodeURIComponent(" read.txt")}`,
      );
      expect(readSpaced.status).toBe(200);
      expect(((await readSpaced.json()) as WorkspaceFileResponse).content).toBe("SPACED_READ");

      const putSpaced = await app.request("/api/plugins/workspace-files/workspaces/ws_r1/files", {
        method: "PUT",
        headers,
        body: JSON.stringify({ path: " write.txt", content: "SPACED_WRITE_V2" }),
      });
      expect(putSpaced.status).toBe(200);
      expect(readFileSync(join(wsDir, "write.txt"), "utf8")).toBe("PLAIN_WRITE");
      expect(readFileSync(join(wsDir, " write.txt"), "utf8")).toBe("SPACED_WRITE_V2");

      const moveSpaced = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_r1/entries",
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ fromPath: " move.txt", toPath: " moved.txt" }),
        },
      );
      expect(moveSpaced.status).toBe(200);
      expect(existsSync(join(wsDir, "move.txt"))).toBe(true);
      expect(existsSync(join(wsDir, " move.txt"))).toBe(false);
      expect(readFileSync(join(wsDir, " moved.txt"), "utf8")).toBe("SPACED_MOVE");

      const delSpaced = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_r1/entries?path=${encodeURIComponent(" delete.txt")}`,
        { method: "DELETE" },
      );
      expect(delSpaced.status).toBe(200);
      expect(existsSync(join(wsDir, "delete.txt"))).toBe(true);
      expect(existsSync(join(wsDir, " delete.txt"))).toBe(false);

      // --- P1 #3: Strict UTF-8 / BOM / Latin-1 / CRLF byte-level preservation ---
      const latin1Res = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_r1/files?path=latin1.txt",
      );
      expect(latin1Res.status).toBe(200);
      const latin1Body = (await latin1Res.json()) as WorkspaceFileResponse;
      expect(latin1Body.isBinary).toBe(false);
      expect(latin1Body.editable).toBe(false);
      expect(latin1Body.encoding).toBe("unsupported");
      expect(latin1Body.content).toBe("");
      expect(readFileSync(join(wsDir, "latin1.txt")).equals(latin1Bytes)).toBe(true);

      const bomRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_r1/files?path=bom.txt",
      );
      expect(bomRes.status).toBe(200);
      const bomBody = (await bomRes.json()) as WorkspaceFileResponse;
      expect(bomBody.editable).toBe(true);
      expect(bomBody.hasBom).toBe(true);
      expect(bomBody.content).toBe("bom-line1\n");
      const bomSave = await app.request("/api/plugins/workspace-files/workspaces/ws_r1/files", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          path: "bom.txt",
          content: bomBody.content,
          hasBom: bomBody.hasBom,
          lineEnding: bomBody.lineEnding,
        }),
      });
      expect(bomSave.status).toBe(200);
      expect(readFileSync(join(wsDir, "bom.txt")).equals(bomBytes)).toBe(true);

      const crlfRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_r1/files?path=crlf.txt",
      );
      expect(crlfRes.status).toBe(200);
      const crlfBody = (await crlfRes.json()) as WorkspaceFileResponse;
      expect(crlfBody.editable).toBe(true);
      expect(crlfBody.lineEnding).toBe("crlf");
      const crlfSave = await app.request("/api/plugins/workspace-files/workspaces/ws_r1/files", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          path: "crlf.txt",
          content: crlfBody.content.replace(/\r\n/g, "\n").replace("line1", "line1X"),
          hasBom: crlfBody.hasBom,
          lineEnding: crlfBody.lineEnding,
        }),
      });
      expect(crlfSave.status).toBe(200);
      expect(
        readFileSync(join(wsDir, "crlf.txt")).equals(Buffer.from("line1X\r\nline2\r\n", "utf8")),
      ).toBe(true);

      // --- R2 P2: Mixed CRLF/LF is read-only & BOM followed by leading U+FEFF body is lossless ---
      const mixedBytes = Buffer.from("a\r\nb\nc\r\n", "utf8");
      writeFileSync(join(wsDir, "mixed.txt"), mixedBytes);
      const mixedRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_r1/files?path=mixed.txt",
      );
      expect(mixedRes.status).toBe(200);
      const mixedBody = (await mixedRes.json()) as WorkspaceFileResponse;
      expect(mixedBody.editable).toBe(false);
      expect(mixedBody.encoding).toBe("utf-8");
      expect(mixedBody.lineEnding).toBe("mixed");
      expect(readFileSync(join(wsDir, "mixed.txt")).equals(mixedBytes)).toBe(true);

      const doubleBomBytes = Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x61, 0x0a]);
      writeFileSync(join(wsDir, "double-bom.txt"), doubleBomBytes);
      const doubleBomRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_r1/files?path=double-bom.txt",
      );
      expect(doubleBomRes.status).toBe(200);
      const doubleBomBody = (await doubleBomRes.json()) as WorkspaceFileResponse;
      expect(doubleBomBody.editable).toBe(true);
      expect(doubleBomBody.hasBom).toBe(true);
      expect(doubleBomBody.content).toBe("\uFEFFa\n");
      const doubleBomSave1 = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_r1/files",
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            path: "double-bom.txt",
            content: doubleBomBody.content,
            hasBom: doubleBomBody.hasBom,
            lineEnding: doubleBomBody.lineEnding,
          }),
        },
      );
      expect(doubleBomSave1.status).toBe(200);
      const doubleBomSaved1 = (await doubleBomSave1.json()) as WorkspaceFileResponse;
      expect(doubleBomSaved1.hasBom).toBe(true);
      expect(doubleBomSaved1.content).toBe("\uFEFFa\n");
      expect(readFileSync(join(wsDir, "double-bom.txt")).equals(doubleBomBytes)).toBe(true);
      const doubleBomSave2 = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_r1/files",
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            path: "double-bom.txt",
            content: doubleBomSaved1.content,
            hasBom: doubleBomSaved1.hasBom,
            lineEnding: doubleBomSaved1.lineEnding,
          }),
        },
      );
      expect(doubleBomSave2.status).toBe(200);
      expect(readFileSync(join(wsDir, "double-bom.txt")).equals(doubleBomBytes)).toBe(true);

      // --- P2: Git literal pathspecs ([id].tsx MUST NOT match i.tsx!) ---
      const bracketDiffRes = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_r1/git/diff?path=${encodeURIComponent("pages/[id].tsx")}`,
      );
      expect(bracketDiffRes.status).toBe(200);
      const bracketDiff = (await bracketDiffRes.json()) as WorkspaceGitDiffResponse;
      expect(bracketDiff.diff).toContain("detail = 2");
      expect(bracketDiff.diff).not.toContain("i.tsx");
      expect(bracketDiff.diff).not.toContain("index = 2");

      const bracketHistRes = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_r1/git/history?path=${encodeURIComponent("pages/[id].tsx")}`,
      );
      expect(bracketHistRes.status).toBe(200);
      const bracketHist = (await bracketHistRes.json()) as WorkspaceGitHistoryResponse;
      expect(bracketHist.commits.map((c) => c.subject)).toEqual(["detail page"]);

      const commitBracketDiffRes = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_r1/git/diff?commit=${encodeURIComponent(iCommit)}&path=${encodeURIComponent("pages/[id].tsx")}`,
      );
      expect(commitBracketDiffRes.status).toBe(200);
      expect(((await commitBracketDiffRes.json()) as WorkspaceGitDiffResponse).diff).toBe("");

      // --- P1 #4: Search yields promptly & honors plugin stop/quiesce cancellation quickly ---
      const tSearchStart = Date.now();
      let timerFiredAt = 0;
      const timerPromise = new Promise<void>((resolve) => {
        setTimeout(() => {
          timerFiredAt = Date.now() - tSearchStart;
          void host.engine.stopPlugin("@agentx/plugin-workspace-files");
          resolve();
        }, 20);
      });
      const searchRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_big/search?q=NEVER_FOUND_NEEDLE_XYZ&mode=content",
      );
      await timerPromise;
      const searchTotalMs = Date.now() - tSearchStart;
      expect(timerFiredAt).toBeLessThan(250);
      expect(searchTotalMs).toBeLessThan(400);
      expect(searchRes.status).toBe(503);
    } finally {
      await host.engine.shutdownAll().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("D-39 regressions: prefers rg (respecting .gitignore and aborting cleanly on stop) and falls back to walker when rg is unavailable", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-wsfiles-d39-"));
    const wsDir = join(base, "ws");
    mkdirSync(join(wsDir, "src"), { recursive: true });
    gitExec(wsDir, ["init", "-b", "main"]);
    writeFileSync(join(wsDir, ".gitignore"), "ignored.log\ndist/\n");
    writeFileSync(join(wsDir, "ignored.log"), "RG_MARKER_IGNORED\n");
    mkdirSync(join(wsDir, "dist"), { recursive: true });
    writeFileSync(join(wsDir, "dist", "bundle.js"), "RG_MARKER_DIST\n");
    writeFileSync(join(wsDir, "src", "main.ts"), "export const x = 'RG_MARKER_FOUND';\n");

    const { searchWorkspace } = await import("../src/server/search.ts");
    const { chmodSync } = await import("node:fs");

    try {
      // 1. rg respects .gitignore by default
      const rgContent = await searchWorkspace(wsDir, "ws_d39", {
        query: "RG_MARKER",
        mode: "content",
        includeHidden: false,
        caseSensitive: true,
        regex: false,
        limit: 50,
      });
      expect(rgContent.results.map((r) => r.path)).toEqual(["src/main.ts"]);

      const rgFiles = await searchWorkspace(wsDir, "ws_d39", {
        query: "RG_MARKER",
        mode: "files",
        includeHidden: false,
        caseSensitive: true,
        regex: false,
        limit: 50,
      });
      expect(rgFiles.results).toEqual([]);

      // 2. Fallback to walker when rg is unavailable (rgPath: null)
      const fallbackRes = await searchWorkspace(wsDir, "ws_d39", {
        query: "RG_MARKER",
        mode: "content",
        includeHidden: false,
        caseSensitive: true,
        regex: false,
        limit: 50,
        rgPath: null,
      });
      expect(fallbackRes.results.map((r) => r.path)).toEqual(["src/main.ts"]);

      // Nested rules override a parent pattern only in their own directory.
      writeFileSync(join(wsDir, "src", ".gitignore"), "!ignored.log\n/local.js\n");
      writeFileSync(join(wsDir, "src", "ignored.log"), "RG_MARKER_ALLOWED\n");
      writeFileSync(join(wsDir, "src", "local.js"), "RG_MARKER_LOCAL\n");
      const files = {
        query: ".",
        mode: "files" as const,
        includeHidden: false,
        caseSensitive: true,
        regex: false,
        limit: 50,
        rgPath: null,
      };
      const visible = await searchWorkspace(wsDir, "ws_d39", files);
      expect(visible.results.map((r) => r.path).sort()).toEqual(["src/ignored.log", "src/main.ts"]);
      const all = await searchWorkspace(wsDir, "ws_d39", { ...files, includeHidden: true });
      expect(all.results.map((r) => r.path)).toContain("dist/bundle.js");

      // 3. Slow rg child process aborts cleanly on AbortSignal
      const slowRg = join(base, "slow-rg.sh");
      writeFileSync(slowRg, "#!/bin/sh\nsleep 5\n");
      chmodSync(slowRg, 0o755);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      const t0 = Date.now();
      let caught: unknown;
      try {
        await searchWorkspace(
          wsDir,
          "ws_d39",
          {
            query: "RG_MARKER",
            mode: "content",
            includeHidden: false,
            caseSensitive: true,
            regex: false,
            limit: 50,
            rgPath: slowRg,
          },
          ac.signal,
        );
      } catch (err) {
        caught = err;
      }
      expect(Date.now() - t0).toBeLessThan(500);
      expect((caught as { status?: number })?.status).toBe(503);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
