import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import { Hono } from "hono";
import type { WorkspaceUploadResponse } from "../src/schema.ts";
import {
  deleteWorkspaceEntry,
  listWorkspaceTree,
  moveWorkspaceEntry,
} from "../src/server/files.ts";
import { ActiveOperationsTracker } from "../src/server/git.ts";
import { createWorkspaceFilesRouter } from "../src/server/routes.ts";
import { uploadWorkspaceFiles } from "../src/server/upload.ts";

describe("@agentx/plugin-workspace-files upload API & security boundaries", () => {
  test("uploads binary/text/empty/nested files, handles 409 conflicts & overwrite, enforces 401/403/400/413, and blocks traversal/symlinks/FIFOs", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-wsupload-test-"));
    const wsDir = join(base, "ws");
    const outsideDir = join(base, "outside");
    mkdirSync(join(wsDir, "src"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const outsideSecret = join(outsideDir, "secret.txt");
    writeFileSync(outsideSecret, "OUTSIDE_UNCHANGED");
    writeFileSync(join(wsDir, "existing.txt"), "ORIGINAL_V1");
    writeFileSync(join(wsDir, "target-link-file.txt"), "LINK_TARGET_V1");
    symlinkSync("target-link-file.txt", join(wsDir, "in-ws-link.txt"));
    symlinkSync("src", join(wsDir, "in-ws-dir-link"));
    symlinkSync(outsideSecret, join(wsDir, "escape-file.txt"));
    symlinkSync(outsideDir, join(wsDir, "escape-dir"));
    symlinkSync("missing-target.txt", join(wsDir, "broken-file-link.txt"));
    symlinkSync("missing-dir", join(wsDir, "broken-dir-link"));

    const now = Date.now();
    const orgA: Organization = { id: "org_a", name: "Org A", createdAt: now, updatedAt: now };
    const orgB: Organization = { id: "org_b", name: "Org B", createdAt: now, updatedAt: now };
    const alice: User = {
      id: "usr_a",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const bob: User = {
      id: "usr_b",
      username: "bob",
      displayName: "Bob",
      createdAt: now,
      updatedAt: now,
    };
    const wsA: Workspace = {
      id: "ws_a",
      orgId: orgA.id,
      type: "local",
      name: "WS A",
      path: wsDir,
      config: {},
      createdBy: alice.id,
      createdAt: now,
      updatedAt: now,
    };

    const authSvc: AuthServiceContract = {
      isOrgMember: (uid, oid) =>
        (uid === alice.id && oid === orgA.id) || (uid === bob.id && oid === orgB.id),
      listOrganizationsForUser: (uid) => (uid === alice.id ? [orgA] : [orgB]),
    };
    const chatSvc: ChatServiceContract = {
      getWorkspace: (id) => (id === wsA.id ? wsA : null),
      listWorkspaces: () => [wsA],
      getProject: () => null,
      listProjects: () => [],
      getChannel: () => null,
      listChannels: () => [],
      getThread: () => null,
      listThreads: () => [],
      resolveConversationOrgId: () => null,
      resolveConversationProject: () => null,
    };

    const tracker = new ActiveOperationsTracker();
    const router = createWorkspaceFilesRouter(chatSvc, authSvc, tracker, {
      preferRipgrep: false,
      maxUploadFileBytes: 4 * 1024 * 1024,
      maxUploadBatchBytes: 5 * 1024 * 1024,
      maxUploadFiles: 4,
    });

    const app = new Hono();
    app.use("/api/*", async (c, next) => {
      const who = c.req.header("x-test-user");
      const envObj = (c.env ?? {}) as { hostVars?: { user?: User } };
      if (!c.env) (c as unknown as { env: unknown }).env = envObj;
      if (who === "alice") envObj.hostVars = { user: alice };
      else if (who === "bob") envObj.hostVars = { user: bob };
      await next();
    });
    app.route("/api", router);

    const postForm = (form: FormData, user = "alice", extraHeaders?: Record<string, string>) => {
      const headers: Record<string, string> = { ...extraHeaders };
      if (user) headers["x-test-user"] = user;
      return app.request("/api/workspaces/ws_a/upload", {
        method: "POST",
        headers,
        body: form,
      });
    };

    try {
      // 1. Auth checks (401 & 403)
      const fAuth = new FormData();
      fAuth.append("files", new File(["hi"], "auth.txt"));
      expect((await postForm(fAuth, "")).status).toBe(401);
      expect((await postForm(fAuth, "bob")).status).toBe(403);

      // 2. Binary PNG + 0-byte empty file + nested path + leading whitespace filename in one batch
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a, 0xff]);
      const batchForm = new FormData();
      batchForm.append("targetDir", "assets");
      batchForm.append("files", new File([pngBytes], "logo.png", { type: "image/png" }));
      batchForm.append("paths", "icons/logo.png");
      batchForm.append("files", new File([], ".gitkeep"));
      batchForm.append("paths", ".gitkeep");
      batchForm.append("files", new File(["SPACED_BODY"], " spaced.txt"));
      batchForm.append("paths", " spaced.txt");

      const batchRes = await postForm(batchForm);
      expect(batchRes.status).toBe(201);
      const batchBody = (await batchRes.json()) as WorkspaceUploadResponse;
      expect(batchBody.workspaceId).toBe("ws_a");
      expect(batchBody.targetDir).toBe("assets");
      expect(batchBody.entries.map((e) => e.path)).toEqual([
        "assets/icons/logo.png",
        "assets/.gitkeep",
        "assets/ spaced.txt",
      ]);
      expect(new Uint8Array(readFileSync(join(wsDir, "assets", "icons", "logo.png")))).toEqual(
        pngBytes,
      );
      expect(readFileSync(join(wsDir, "assets", ".gitkeep")).byteLength).toBe(0);
      expect(readFileSync(join(wsDir, "assets", " spaced.txt"), "utf8")).toBe("SPACED_BODY");

      // Fallback to File.name when 'paths' field is omitted + >2MB binary content download works
      const largeBin = new Uint8Array(2 * 1024 * 1024 + 512);
      largeBin[0] = 0x89;
      largeBin[largeBin.length - 1] = 0x7f;
      const largeForm = new FormData();
      largeForm.append("files", new File([largeBin], "bundle.bin"));
      const largeUpRes = await postForm(largeForm);
      expect(largeUpRes.status).toBe(201);

      const dlLargeRes = await app.request(
        "/api/workspaces/ws_a/files/content?path=bundle.bin&download=true",
        { headers: { "x-test-user": "alice" } },
      );
      expect(dlLargeRes.status).toBe(200);
      expect(new Uint8Array(await dlLargeRes.arrayBuffer()).byteLength).toBe(largeBin.byteLength);

      // 3. Conflict detection (409) prevents partial writes & parent dir creation, overwrite=true replaces
      const conflictSingle = new FormData();
      conflictSingle.append("files", new File(["NEW_V2"], "existing.txt"));
      conflictSingle.append("files", new File(["SHOULD_NOT_WRITE"], "never.txt"));
      conflictSingle.append("paths", "existing.txt");
      conflictSingle.append("paths", "uncreated-sub/never.txt");
      const conflictRes = await postForm(conflictSingle);
      expect(conflictRes.status).toBe(409);
      const conflictJson = (await conflictRes.json()) as {
        error: string;
        conflicts: string[];
        message: string;
      };
      expect(conflictJson.error).toBe("already_exists");
      expect(conflictJson.conflicts).toEqual(["existing.txt"]);
      expect(readFileSync(join(wsDir, "existing.txt"), "utf8")).toBe("ORIGINAL_V1");
      expect(existsSync(join(wsDir, "uncreated-sub"))).toBe(false);

      // Multi-file conflict lists all conflicting files
      const conflictMulti = new FormData();
      conflictMulti.append("files", new File(["A"], "existing.txt"));
      conflictMulti.append("files", new File(["B"], "in-ws-link.txt"));
      const conflictMultiRes = await postForm(conflictMulti);
      expect(conflictMultiRes.status).toBe(409);
      const conflictMultiJson = (await conflictMultiRes.json()) as {
        conflicts: string[];
        message: string;
      };
      expect(conflictMultiJson.conflicts).toEqual(["existing.txt", "in-ws-link.txt"]);
      expect(conflictMultiJson.message).toContain("2 files already exist");

      // Overwrite=true updates both regular file and in-workspace file symlink target
      const overwriteForm = new FormData();
      overwriteForm.append("overwrite", "true");
      overwriteForm.append("files", new File(["REPLACED_V2"], "existing.txt"));
      overwriteForm.append("files", new File(["LINK_TARGET_V2"], "in-ws-link.txt"));
      const overwriteRes = await postForm(overwriteForm);
      expect(overwriteRes.status).toBe(201);
      expect(readFileSync(join(wsDir, "existing.txt"), "utf8")).toBe("REPLACED_V2");
      expect(readFileSync(join(wsDir, "target-link-file.txt"), "utf8")).toBe("LINK_TARGET_V2");

      // 4. Security boundaries: traversal, escaping symlinks, directory collision, parent-not-dir, FIFO
      for (const bad of [
        { dir: "../outside", path: "pwn.txt", status: 403 },
        { dir: "src", path: "../outside/pwn.txt", status: 403 },
        { dir: "", path: "/etc/passwd", status: 403 },
        { dir: "", path: "win\\file.txt", status: 403 },
        { dir: "", path: "escape-file.txt", status: 403 },
        { dir: "escape-dir", path: "pwn.txt", status: 403 },
        { dir: "", path: "broken-file-link.txt", status: 403 },
        { dir: "broken-dir-link", path: "pwn.txt", status: 403 },
        { dir: "", path: "src", status: 400 },
        { dir: "", path: "in-ws-dir-link", status: 400 },
        { dir: "existing.txt", path: "child.txt", status: 400 },
      ]) {
        const f = new FormData();
        f.append("targetDir", bad.dir);
        f.append("overwrite", "true");
        f.append("files", new File(["BAD"], "x.txt"));
        f.append("paths", bad.path);
        const res = await postForm(f);
        expect(res.status).toBe(bad.status);
      }
      expect(readFileSync(outsideSecret, "utf8")).toBe("OUTSIDE_UNCHANGED");
      expect(existsSync(join(outsideDir, "pwn.txt"))).toBe(false);

      const fifoPath = join(wsDir, "upload.fifo");
      if (Bun.spawnSync(["mkfifo", fifoPath]).exitCode === 0) {
        const fifoForm = new FormData();
        fifoForm.append("overwrite", "true");
        fifoForm.append("files", new File(["DATA"], "upload.fifo"));
        expect((await postForm(fifoForm)).status).toBe(403);
      }

      // 5. Validation & 413 limits (non-multipart, malformed multipart, empty files, non-File, duplicate, maxFiles, maxFileBytes, maxBatchBytes, content-length)
      expect(
        (
          await app.request("/api/workspaces/ws_a/upload", {
            method: "POST",
            headers: { "x-test-user": "alice", "content-type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await app.request("/api/workspaces/ws_a/upload", {
            method: "POST",
            headers: {
              "x-test-user": "alice",
              "content-type": "multipart/form-data; boundary=broken",
            },
            body: "--broken-not-valid",
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await app.request("/api/workspaces/ws_a/upload", {
            method: "POST",
            headers: {
              "x-test-user": "alice",
              "content-type": "multipart/form-data; boundary=abc",
              "content-length": String(20 * 1024 * 1024),
            },
            body: "",
          })
        ).status,
      ).toBe(413);

      const emptyFilesForm = new FormData();
      emptyFilesForm.append("targetDir", "src");
      expect((await postForm(emptyFilesForm)).status).toBe(400);

      const stringFileForm = new FormData();
      stringFileForm.append("files", "not-a-blob");
      expect((await postForm(stringFileForm)).status).toBe(400);

      const dupForm = new FormData();
      dupForm.append("files", new File(["1"], "dup.txt"));
      dupForm.append("files", new File(["2"], "dup.txt"));
      expect((await postForm(dupForm)).status).toBe(400);

      const tooManyForm = new FormData();
      for (let i = 0; i < 5; i++) {
        tooManyForm.append("files", new File(["x"], `f${i}.txt`));
      }
      expect((await postForm(tooManyForm)).status).toBe(400);

      const tooBigFile = new FormData();
      tooBigFile.append("files", new File([new Uint8Array(4 * 1024 * 1024 + 10)], "too-large.bin"));
      tooBigFile.append("paths", "never-created-413/too-large.bin");
      expect((await postForm(tooBigFile)).status).toBe(413);
      expect(existsSync(join(wsDir, "never-created-413"))).toBe(false);

      const tooBigBatch = new FormData();
      tooBigBatch.append("files", new File([new Uint8Array(3 * 1024 * 1024)], "part1.bin"));
      tooBigBatch.append("files", new File([new Uint8Array(3 * 1024 * 1024)], "part2.bin"));
      expect((await postForm(tooBigBatch)).status).toBe(413);

      // Direct unit checks on uploadWorkspaceFiles & files.ts edge branches
      const rootReal = realpathSync(wsDir);
      expect(() => uploadWorkspaceFiles(rootReal, "ws_a", [])).toThrow("At least one file");
      expect(() =>
        uploadWorkspaceFiles(
          rootReal,
          "ws_a",
          [
            { relativePath: "a.txt", bytes: new Uint8Array(10) },
            { relativePath: "b.txt", bytes: new Uint8Array(10) },
          ],
          { maxFiles: 1 },
        ),
      ).toThrow("Cannot upload more than 1");
      expect(() =>
        uploadWorkspaceFiles(
          rootReal,
          "ws_a",
          [{ relativePath: "a.txt", bytes: new Uint8Array(20) }],
          { maxFileBytes: 10 },
        ),
      ).toThrow("exceeds 10 byte");
      expect(() =>
        uploadWorkspaceFiles(
          rootReal,
          "ws_a",
          [
            { relativePath: "a.txt", bytes: new Uint8Array(8) },
            { relativePath: "b.txt", bytes: new Uint8Array(8) },
          ],
          { maxFileBytes: 10, maxBatchBytes: 12 },
        ),
      ).toThrow("Upload batch exceeds 12 byte");

      expect(() => listWorkspaceTree(rootReal, "ws_a", "existing.txt", false)).toThrow(
        "not a directory",
      );
      expect(moveWorkspaceEntry(rootReal, "existing.txt", "existing.txt")).toEqual({
        fromPath: "existing.txt",
        toPath: "existing.txt",
      });
      expect(() => moveWorkspaceEntry(rootReal, "no-such.txt", "other.txt")).toThrow("not found");
      expect(() => deleteWorkspaceEntry(rootReal, "no-such.txt", false)).toThrow("not found");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
