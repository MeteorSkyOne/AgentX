import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  WorkspaceGitDiffResponse,
  WorkspaceGitHistoryResponse,
  WorkspaceSearchResponse,
} from "../src/schema.ts";
import { workspaceFilesPlugin } from "../src/server/index.ts";

function gitExec(cwd: string, args: string[]): string {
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
  return res.stdout.toString("utf8").trim();
}

describe("@agentx/plugin-workspace-files M-FE5 diff, raw content, wholeWord search, & history pagination (TDD)", () => {
  test("serves raw file content with MIME & traversal protection, wholeWord search, paginated history, and structured Monaco git diff", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-wsfiles-mfe5-"));
    const wsDir = join(base, "ws");
    const outsideDir = join(base, "outside");
    mkdirSync(join(wsDir, "src"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const secretOutside = join(outsideDir, "secret.txt");
    writeFileSync(secretOutside, "SECRET_DATA");
    symlinkSync(secretOutside, join(wsDir, "escape.txt"));

    // Create PNG & HTML & source files
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    writeFileSync(join(wsDir, "logo.png"), pngBytes);
    writeFileSync(join(wsDir, "page.html"), "<script>alert(1)</script>");
    writeFileSync(
      join(wsDir, "src", "words.ts"),
      "const foo = 1;\nconst foobar = 2;\nconst bar_foo = 3;\nconst FOO = 4;\n",
    );

    // Git history across multiple commits + branches
    gitExec(wsDir, ["init", "-b", "main"]);
    writeFileSync(join(wsDir, "src", "app.ts"), "export const v = 1;\n");
    writeFileSync(join(wsDir, "src", "oldname.ts"), "export const moved = true;\n");
    gitExec(wsDir, [
      "add",
      "src/app.ts",
      "src/oldname.ts",
      "src/words.ts",
      "logo.png",
      "page.html",
    ]);
    gitExec(wsDir, ["commit", "-m", "commit 1: initial"]);
    const c1 = gitExec(wsDir, ["rev-parse", "HEAD"]);

    writeFileSync(join(wsDir, "src", "app.ts"), "export const v = 2;\n");
    gitExec(wsDir, ["mv", "src/oldname.ts", "src/newname.ts"]);
    gitExec(wsDir, ["add", "src/app.ts"]);
    gitExec(wsDir, ["commit", "-m", "commit 2: update and rename"]);
    const c2 = gitExec(wsDir, ["rev-parse", "HEAD"]);

    // Create feature branch with extra commit
    gitExec(wsDir, ["checkout", "-b", "feat/ui"]);
    writeFileSync(join(wsDir, "src", "app.ts"), "export const v = 3;\n");
    gitExec(wsDir, ["add", "src/app.ts"]);
    gitExec(wsDir, ["commit", "-m", "commit 3: feat branch"]);

    // Unstaged modification on top of feat/ui
    writeFileSync(join(wsDir, "src", "app.ts"), "export const v = 4;\n");
    // Staged modification
    writeFileSync(join(wsDir, "src", "staged.ts"), "export const staged = 1;\n");
    gitExec(wsDir, ["add", "src/staged.ts"]);
    // Untracked file
    writeFileSync(join(wsDir, "src", "untracked.ts"), "export const fresh = true;\n");

    const now = Date.now();
    const org: Organization = { id: "org_1", name: "Org 1", createdAt: now, updatedAt: now };
    const user: User = {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const ws: Workspace = {
      id: "ws_1",
      orgId: org.id,
      type: "local",
      name: "WS 1",
      path: wsDir,
      config: {},
      createdBy: user.id,
      createdAt: now,
      updatedAt: now,
    };
    const project: Project = {
      id: "prj_1",
      orgId: org.id,
      name: "Prj 1",
      workspaceId: ws.id,
      createdBy: user.id,
      createdAt: now,
      updatedAt: now,
    };

    const authSvc: AuthServiceContract = {
      isOrgMember: (uid, oid) => uid === user.id && oid === org.id,
      listOrganizationsForUser: () => [org],
    };
    const chatSvc: ChatServiceContract = {
      getWorkspace: (id) => (id === ws.id ? ws : null),
      listWorkspaces: () => [ws],
      getProject: (id) => (id === project.id ? project : null),
      listProjects: () => [project],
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

    const app = new Hono();
    app.route(
      "/api/plugins",
      host.routers.createDispatcher(async (c, next) => {
        (c as unknown as { set: (k: string, v: unknown) => void }).set("user", user);
        await next();
      }),
    );

    try {
      await host.engine.startAll();

      // 1. Raw file content endpoint + MIME + security
      const pngRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/files/content?path=logo.png",
      );
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get("content-type")).toBe("image/png");
      expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(pngRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      const gotPng = Buffer.from(await pngRes.arrayBuffer());
      expect(gotPng.equals(pngBytes)).toBe(true);

      const htmlRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/files/content?path=page.html",
      );
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-disposition")).toContain("attachment");
      expect(htmlRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

      const { buildContentResponseHeaders } = await import("../src/server/routes-helpers.ts");
      const pdfHeaders = buildContentResponseHeaders("application/pdf", 123, 'doc"1.pdf', false);
      expect(pdfHeaders["content-disposition"]).toBe('attachment; filename="doc_1.pdf"');
      expect(pdfHeaders["content-security-policy"]).toBe("default-src 'none'; sandbox");

      const dlRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/files/content?path=src/words.ts&download=1",
      );
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("content-disposition")).toContain("attachment");
      expect(dlRes.headers.get("content-disposition")).toContain("words.ts");

      expect(
        (
          await app.request(
            "/api/plugins/workspace-files/workspaces/ws_1/files/content?path=../outside/secret.txt",
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(
            "/api/plugins/workspace-files/workspaces/ws_1/files/content?path=escape.txt",
          )
        ).status,
      ).toBe(403);

      // 2. Search wholeWord (case-insensitive & case-sensitive & regex)
      const wwRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/search?q=foo&mode=content&wholeWord=true&caseSensitive=true",
      );
      expect(wwRes.status).toBe(200);
      const ww = (await wwRes.json()) as WorkspaceSearchResponse;
      expect(ww.results.map((r) => r.line)).toEqual([1]);

      const wwInsensitiveRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/search?q=foo&mode=content&wholeWord=true&caseSensitive=false",
      );
      const wwInsensitive = (await wwInsensitiveRes.json()) as WorkspaceSearchResponse;
      expect(wwInsensitive.results.map((r) => r.line)).toEqual([1, 4]);

      const wwRegexRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/search?q=foo%7Cbar&mode=content&wholeWord=true&regex=true&caseSensitive=true",
      );
      const wwRegex = (await wwRegexRes.json()) as WorkspaceSearchResponse;
      expect(wwRegex.results.map((r) => r.line)).toEqual([1]);

      // 3. Git history pagination (offset, limit, hasMore)
      const page1Res = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/history?limit=2&offset=0",
      );
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as WorkspaceGitHistoryResponse;
      expect(page1.commits.length).toBe(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.offset).toBe(0);

      const page2Res = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/history?limit=2&offset=2",
      );
      expect(page2Res.status).toBe(200);
      const page2 = (await page2Res.json()) as WorkspaceGitHistoryResponse;
      expect(page2.commits.length).toBe(1);
      expect(page2.commits[0]?.hash).toBe(c1);
      expect(page2.hasMore).toBe(false);

      // 4. Structured git diff: working_tree, staged, untracked, commit (with rename & root), branch
      const wtDiffRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/diff?scope=working_tree&path=src/app.ts",
      );
      expect(wtDiffRes.status).toBe(200);
      const wtDiff = (await wtDiffRes.json()) as WorkspaceGitDiffResponse;
      expect(wtDiff.scope).toBe("working_tree");
      expect(wtDiff.original).toBe("export const v = 3;\n");
      expect(wtDiff.modified).toBe("export const v = 4;\n");
      expect(wtDiff.isBinary).toBe(false);
      expect(wtDiff.diff).toContain("+export const v = 4;");

      const stagedDiffRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/diff?scope=working_tree&staged=true&path=src/staged.ts",
      );
      const stagedDiff = (await stagedDiffRes.json()) as WorkspaceGitDiffResponse;
      expect(stagedDiff.original).toBe("");
      expect(stagedDiff.modified).toBe("export const staged = 1;\n");

      const untrackedDiffRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/diff?scope=working_tree&path=src/untracked.ts",
      );
      const untrackedDiff = (await untrackedDiffRes.json()) as WorkspaceGitDiffResponse;
      expect(untrackedDiff.status).toBe("untracked");
      expect(untrackedDiff.original).toBe("");
      expect(untrackedDiff.modified).toBe("export const fresh = true;\n");

      const commitRenameRes = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_1/git/diff?scope=commit&commit=${c2}&path=src/newname.ts`,
      );
      expect(commitRenameRes.status).toBe(200);
      const commitRename = (await commitRenameRes.json()) as WorkspaceGitDiffResponse;
      expect(commitRename.scope).toBe("commit");
      expect(commitRename.oldPath).toBe("src/oldname.ts");
      expect(commitRename.original).toBe("export const moved = true;\n");
      expect(commitRename.modified).toBe("export const moved = true;\n");

      const rootCommitRes = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_1/git/diff?scope=commit&commit=${c1}&path=logo.png`,
      );
      expect(rootCommitRes.status).toBe(200);
      const rootCommit = (await rootCommitRes.json()) as WorkspaceGitDiffResponse;
      expect(rootCommit.isBinary).toBe(true);
      expect(rootCommit.original).toBe("");
      expect(rootCommit.modified).toBe("");

      const branchDiffRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/diff?scope=branch&target=main&compare=feat/ui&path=src/app.ts",
      );
      expect(branchDiffRes.status).toBe(200);
      const branchDiff = (await branchDiffRes.json()) as WorkspaceGitDiffResponse;
      expect(branchDiff.scope).toBe("branch");
      expect(branchDiff.original).toBe("export const v = 2;\n");
      expect(branchDiff.modified).toBe("export const v = 3;\n");
      expect(branchDiff.diff).toContain("+export const v = 3;");

      // 5. Git status with scope=branch and scope=commit + history query filter
      const branchStatusRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/status?scope=branch&target=main&compare=feat/ui",
      );
      expect(branchStatusRes.status).toBe(200);
      const branchStatus = (await branchStatusRes.json()) as {
        changes?: Array<{ path: string; status: string }>;
      };
      expect(branchStatus.changes?.some((c) => c.path === "src/app.ts")).toBe(true);

      // D-39: scope=branch without explicit target auto-selects default base (main) instead of self-diffing feat/ui...feat/ui
      const autoBranchStatusRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/status?scope=branch",
      );
      expect(autoBranchStatusRes.status).toBe(200);
      const autoBranchStatus = (await autoBranchStatusRes.json()) as {
        target?: string;
        compare?: string;
        changes?: Array<{ path: string; status: string }>;
      };
      expect(autoBranchStatus.target).toBe("main");
      expect(autoBranchStatus.compare).toBe("feat/ui");
      expect(autoBranchStatus.changes?.some((c) => c.path === "src/app.ts")).toBe(true);

      const autoBranchDiffRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/diff?scope=branch&path=src/app.ts",
      );
      expect(autoBranchDiffRes.status).toBe(200);
      const autoBranchDiff = (await autoBranchDiffRes.json()) as WorkspaceGitDiffResponse;
      expect(autoBranchDiff.original).toBe("export const v = 2;\n");
      expect(autoBranchDiff.modified).toBe("export const v = 3;\n");

      const commitStatusRes = await app.request(
        `/api/plugins/workspace-files/workspaces/ws_1/git/status?scope=commit&commit=${c2}`,
      );
      expect(commitStatusRes.status).toBe(200);
      const commitStatus = (await commitStatusRes.json()) as {
        changes?: Array<{ path: string; oldPath?: string; status: string }>;
      };
      expect(
        commitStatus.changes?.some(
          (c) => c.path === "src/newname.ts" && c.oldPath === "src/oldname.ts",
        ),
      ).toBe(true);

      const filteredHistRes = await app.request(
        "/api/plugins/workspace-files/workspaces/ws_1/git/history?q=rename",
      );
      expect(filteredHistRes.status).toBe(200);
      const filteredHist = (await filteredHistRes.json()) as WorkspaceGitHistoryResponse;
      expect(filteredHist.commits.length).toBe(1);
      expect(filteredHist.commits[0]?.hash).toBe(c2);
    } finally {
      await host.engine.shutdownAll().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });
});
