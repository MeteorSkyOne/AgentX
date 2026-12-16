import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import type { AgentRuntimeProvider, RuntimeAttachment, RuntimeEvent } from "@agentx/protocol";
import { type AgentXKernel, createKernel } from "../src/kernel.ts";
import { AttachmentStorageService } from "../src/services/attachment-storage.ts";

const tempDirs: string[] = [];
const kernels: AgentXKernel[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (kernels.length > 0) {
    const k = kernels.pop();
    if (k) await k.shutdown();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("Kernel Attachment Storage, Multipart Upload, XSS Streaming & Runtime Resolution", () => {
  test("AttachmentStorageService confines paths and blocks symlink/dotdot traversal", async () => {
    const root = makeTempDir("agentx-att-unit-");
    const outside = makeTempDir("agentx-att-outside-");
    writeFileSync(join(outside, "secret.txt"), "top-secret");

    const svc = new AttachmentStorageService(root);
    const saved = svc.saveBuffer({
      orgId: "org_1",
      messageId: "msg_1",
      attachmentId: "att_1",
      filename: "../../evil name.txt",
      contentType: "text/plain",
      data: Buffer.from("hello"),
    });
    expect(saved.storagePath).toContain("org_1/");
    expect(saved.storagePath).not.toContain("..");
    expect(svc.resolveConfinedPath(saved.storagePath)).toBe(join(root, saved.storagePath));

    // Traversal attempts return null
    expect(svc.resolveConfinedPath("../secret.txt")).toBeNull();
    expect(svc.resolveConfinedPath("/etc/passwd")).toBeNull();

    // Symlink escaping attachmentsDir returns null
    const linkPath = join(root, "escape.txt");
    symlinkSync(join(outside, "secret.txt"), linkPath);
    expect(svc.resolveConfinedPath("escape.txt")).toBeNull();

    // saveUploadedFile works cleanly for browser File instances
    const uploaded = await svc.saveUploadedFile({
      orgId: "org_1",
      messageId: "msg_2",
      attachmentId: "att_2",
      file: new File(["hello-file"], "upload.md", { type: "text/markdown" }),
    });
    expect(uploaded.kind).toBe("text");
    expect(uploaded.sizeBytes).toBe(10);
    expect(svc.resolveConfinedPath(uploaded.storagePath)).toBeTruthy();
  });

  test("multipart upload -> RuntimeAttachment.localPath -> XSS streaming headers -> delete cleanup", async () => {
    const dataDir = makeTempDir("agentx-att-data-");
    const workspaceDir = makeTempDir("agentx-att-ws-");
    const receivedAttachments: RuntimeAttachment[][] = [];

    const kernel = createKernel({
      dbPath: ":memory:",
      dataDir,
      setupToken: "setup-att",
    });
    kernels.push(kernel);

    const stubRuntime: AgentRuntimeProvider = {
      kind: "stub",
      displayName: "Stub",
      async startSession() {
        const queue: RuntimeEvent[] = [];
        let waiter: (() => void) | null = null;
        let done = false;
        const push = (ev: RuntimeEvent) => {
          queue.push(ev);
          if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled")
            done = true;
          waiter?.();
          waiter = null;
        };
        return {
          async send(input) {
            receivedAttachments.push(input.attachments);
            push({ type: "delta", text: "Received attachments" });
            push({ type: "completed", text: "Received attachments" });
          },
          async *events() {
            while (!done || queue.length > 0) {
              if (queue.length === 0) {
                await new Promise<void>((r) => {
                  waiter = r;
                });
              }
              while (queue.length > 0) {
                const ev = queue.shift();
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => "stub_att_1",
          isAlive: () => true,
          async close() {
            done = true;
            waiter?.();
          },
          async respondToInputRequest() {},
        };
      },
    };

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "test-att-runtime",
          name: "Test Att",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          await ctx.effect(() => ctx.service("runtimes").register(stubRuntime));
        },
      }),
    );
    await kernel.start();

    const setupRes = await kernel.httpApp.request("/api/core/auth/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        setupToken: "setup-att",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      }),
    });
    const { token, org } = (await setupRes.json()) as { token: string; org: { id: string } };
    const authHeaders = { Authorization: `Bearer ${token}` };
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    const ws = (await (
      await kernel.httpApp.request(`/api/core/orgs/${org.id}/workspaces`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "WS", path: workspaceDir }),
      })
    ).json()) as { id: string };
    const prj = (await (
      await kernel.httpApp.request(`/api/core/orgs/${org.id}/projects`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Prj", workspaceId: ws.id }),
      })
    ).json()) as { id: string };
    const ch = (await (
      await kernel.httpApp.request(`/api/core/projects/${prj.id}/channels`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "general", type: "text" }),
      })
    ).json()) as { id: string };
    const agt = (await (
      await kernel.httpApp.request(`/api/core/orgs/${org.id}/agents`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          kind: "stub",
          name: "Stub",
          handle: "stub",
          configWorkspaceId: ws.id,
          defaultWorkspaceId: ws.id,
        }),
      })
    ).json()) as { id: string };
    await kernel.httpApp.request(`/api/core/channels/${ch.id}/members`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ members: [{ agentId: agt.id }] }),
    });

    // Upload PNG + dangerous SVG + text via multipart
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const form = new FormData();
    form.set("body", "Check these files");
    form.append("files", new File([pngBytes], "shot.png", { type: "image/png" }));
    form.append(
      "files",
      new File(["<svg><script>alert(1)</script></svg>"], "xss.svg", { type: "image/svg+xml" }),
    );
    form.append("files", new File(["hello world"], "note.txt", { type: "text/plain" }));

    const msgRes = await kernel.httpApp.request(
      `/api/core/conversations/channel/${ch.id}/messages`,
      {
        method: "POST",
        headers: authHeaders,
        body: form,
      },
    );
    expect(msgRes.status).toBe(201);
    const created = (await msgRes.json()) as {
      id: string;
      attachments: Array<{ id: string; filename: string; kind: string; contentType: string }>;
    };
    expect(created.attachments).toHaveLength(3);

    await kernel.orchestrator.waitForIdle(2_000);
    expect(receivedAttachments).toHaveLength(1);
    const firstAtts = receivedAttachments[0];
    expect(firstAtts).toHaveLength(3);
    for (const att of firstAtts ?? []) {
      expect(existsSync(att.localPath)).toBe(true);
    }

    const pngAtt = created.attachments.find((a) => a.filename === "shot.png");
    const svgAtt = created.attachments.find((a) => a.filename === "xss.svg");
    if (!pngAtt || !svgAtt) throw new Error("Missing expected attachments");

    // Unauthenticated content request -> 401
    const unauth = await kernel.httpApp.request(`/api/core/attachments/${pngAtt.id}/content`);
    expect(unauth.status).toBe(401);

    // PNG inline
    const pngRes = await kernel.httpApp.request(`/api/core/attachments/${pngAtt.id}/content`, {
      headers: authHeaders,
    });
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngRes.headers.get("content-disposition")).toContain("inline");

    // PNG forced download
    const pngDl = await kernel.httpApp.request(
      `/api/core/attachments/${pngAtt.id}/content?download=1`,
      { headers: authHeaders },
    );
    expect(pngDl.status).toBe(200);
    expect(pngDl.headers.get("content-disposition")).toContain("attachment");

    // SVG must ALWAYS force attachment + sandbox CSP for XSS protection
    const svgRes = await kernel.httpApp.request(`/api/core/attachments/${svgAtt.id}/content`, {
      headers: authHeaders,
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRes.headers.get("content-disposition")).toContain("attachment");
    expect(svgRes.headers.get("content-security-policy")).toContain("sandbox");

    // Deleting message cleans files on disk
    const localPaths = (firstAtts ?? []).map((a) => a.localPath);
    // If the row cannot be deleted, its attachment must still be readable.
    kernel.db.sqlite.run(
      "CREATE TRIGGER prevent_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    );
    expect(() => kernel.chat.deleteMessage(created.id)).toThrow("blocked");
    for (const p of localPaths) expect(existsSync(p)).toBe(true);
    kernel.db.sqlite.run("DROP TRIGGER prevent_delete");
    const delRes = await kernel.httpApp.request(`/api/core/messages/${created.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(204);
    for (const p of localPaths) {
      expect(existsSync(p)).toBe(false);
    }
  });
});
