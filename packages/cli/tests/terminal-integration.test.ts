import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerminalFrame } from "@agentx/plugin-terminal/schema";
import { createTerminalClient, registerTerminalWebPlugin } from "@agentx/plugin-terminal/web";
import { useSlotStore } from "@agentx/web-core";
import { assembleAgentX } from "../src/cli.ts";

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function readLiveSse(url: string, token: string, signal: AbortSignal) {
  const frames: TerminalFrame[] = [];
  const dec = new TextDecoder("utf-8", { fatal: false });
  let text = "";
  let closed = false;

  const task = (async () => {
    try {
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${token}` },
        signal,
      });
      if (!res.ok || !res.body) {
        closed = true;
        return;
      }
      const reader = res.body.getReader();
      const sseDec = new TextDecoder("utf-8");
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += sseDec.decode(value, { stream: true });
          while (true) {
            const idx = buf.indexOf("\n\n");
            if (idx < 0) break;
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of block.split("\n")) {
              if (!line.startsWith("data:")) continue;
              const raw = line.slice(5).trim();
              if (!raw) continue;
              const frame = JSON.parse(raw) as TerminalFrame;
              frames.push(frame);
              if (frame.type === "output") {
                text += dec.decode(Buffer.from(frame.data, "base64"), { stream: true });
              }
            }
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    } catch {
      // Aborted.
    } finally {
      closed = true;
    }
  })();

  return {
    frames,
    text: () => text,
    waitForText: (needle: string, timeoutMs = 3_000) =>
      waitUntil(() => text.includes(needle), timeoutMs),
    waitForClose: async (timeoutMs = 3_000) => {
      await waitUntil(() => closed, timeoutMs);
      await task;
    },
  };
}

describe("M2 Batch 4b: Kernel + @agentx/plugin-terminal full-stack integration (TDD)", () => {
  test("serves live PTY over HTTP/SSE with org isolation, resize, lossless reconnect, reloadPlugin process cleanup, and UI slot registration", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agentx-cli-term-"));
    const wsDir = join(tmp, "ws");
    mkdirSync(wsDir, { recursive: true });

    const kernel = await assembleAgentX({ dbPath: ":memory:", setupToken: "term-tok" });
    try {
      const started = await kernel.start();
      expect(started.failed).toEqual([]);
      const server = kernel.listen(0);
      const baseUrl = `http://127.0.0.1:${server.port}/api/plugins/terminal`;

      const {
        user: alice,
        org: orgA,
        token: tokenA,
      } = await kernel.auth.setupAdmin({
        setupToken: "term-tok",
        username: "alice",
        displayName: "Alice",
        password: "password123",
      });

      const now = Date.now();
      const hashB = await Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });
      kernel.db.sqlite.run(
        "INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ["org_b_term", "Org B", now, now],
      );
      kernel.db.sqlite.run(
        "INSERT INTO users (id, username, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        ["usr_b_term", "bob", "Bob", hashB, now, now],
      );
      kernel.db.sqlite.run(
        "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
        ["org_b_term", "usr_b_term", "owner", now],
      );
      const tokenB = (await kernel.auth.login("bob", "password123")).token;

      const ws = kernel.chat.createWorkspace({
        orgId: orgA.id,
        name: "Term WS",
        path: wsDir,
        createdBy: alice.id,
      });
      const prj = kernel.chat.createProject({
        orgId: orgA.id,
        name: "Term Prj",
        workspaceId: ws.id,
        createdBy: alice.id,
      });

      const clientA = createTerminalClient(baseUrl, tokenA);
      const clientB = createTerminalClient(baseUrl, tokenB);

      // 1. Project workspace lookup + cross-org 403
      const prjA = await clientA.projects[":projectId"].workspace.$get({
        param: { projectId: prj.id },
      });
      expect(prjA.status).toBe(200);
      expect((await prjA.json()).workspace.id).toBe(ws.id);

      const prjB = await clientB.projects[":projectId"].workspace.$get({
        param: { projectId: prj.id },
      });
      expect(prjB.status).toBe(403);
      await prjB.text();

      // 2. Spawn session + cross-org blocked
      const createRes = await clientA.workspaces[":workspaceId"].sessions.$post({
        param: { workspaceId: ws.id },
        json: { title: "Integration Shell", cols: 88, rows: 26 },
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()).session;
      expect(created.cwd).toBe(realpathSync(wsDir));

      const bobStream = await fetch(
        `${baseUrl}/workspaces/${ws.id}/sessions/${created.id}/stream`,
        { headers: { authorization: `Bearer ${tokenB}` } },
      );
      expect(bobStream.status).toBe(403);
      await bobStream.text();

      // 3. Live SSE stream + resize + reconnect cursor + job-control grandchild cleanup on reloadPlugin
      const ac1 = new AbortController();
      const s1 = readLiveSse(
        `${baseUrl}/workspaces/${ws.id}/sessions/${created.id}/stream`,
        tokenA,
        ac1.signal,
      );
      const input1 = await clientA.workspaces[":workspaceId"].sessions[":sessionId"].input.$post({
        param: { workspaceId: ws.id, sessionId: created.id },
        json: { data: "pwd; printf '%s_%s\\n' LIVE HTTP_OK\n" },
      });
      expect(input1.status).toBe(200);
      await input1.text();
      await s1.waitForText("LIVE_HTTP_OK");
      expect(s1.text()).toContain(realpathSync(wsDir));

      const resizeRes = await clientA.workspaces[":workspaceId"].sessions[
        ":sessionId"
      ].resize.$post({
        param: { workspaceId: ws.id, sessionId: created.id },
        json: { cols: 112, rows: 34 },
      });
      expect(resizeRes.status).toBe(200);
      expect((await resizeRes.json()).session.cols).toBe(112);

      const lastSeq = Math.max(
        0,
        ...s1.frames.filter((f) => f.type === "output").map((f) => f.seq),
      );
      ac1.abort();
      await s1.waitForClose();

      const input2 = await clientA.workspaces[":workspaceId"].sessions[":sessionId"].input.$post({
        param: { workspaceId: ws.id, sessionId: created.id },
        json: { data: "stty size; sleep 30 & printf 'RELOAD_PIDS=%s:%s\\n' $$ $!\n" },
      });
      expect(input2.status).toBe(200);
      await input2.text();

      const ac2 = new AbortController();
      const s2 = readLiveSse(
        `${baseUrl}/workspaces/${ws.id}/sessions/${created.id}/stream?afterSeq=${lastSeq}`,
        tokenA,
        ac2.signal,
      );
      await waitUntil(() => /RELOAD_PIDS=\d+:\d+/.test(s2.text()), 3_000);
      expect(s2.text()).toContain("34 112");
      expect(s2.text()).not.toContain("LIVE_HTTP_OK");

      const pidMatch = s2.text().match(/RELOAD_PIDS=(\d+):(\d+)/);
      expect(pidMatch).not.toBeNull();
      const shellPid = Number(pidMatch?.[1] ?? 0);
      const bgPid = Number(pidMatch?.[2] ?? 0);
      expect(isPidAlive(shellPid)).toBe(true);
      expect(isPidAlive(bgPid)).toBe(true);

      // 4. Hot reload plugin -> closes stream, kills PTY + grandchild, re-mounts fresh router!
      await kernel.engine.reloadPlugin("@agentx/plugin-terminal");
      await s2.waitForClose();
      await waitUntil(() => !isPidAlive(shellPid) && !isPidAlive(bgPid), 2_000);
      expect(isPidAlive(shellPid)).toBe(false);
      expect(isPidAlive(bgPid)).toBe(false);

      const afterReload = await clientA.workspaces[":workspaceId"].sessions.$get({
        param: { workspaceId: ws.id },
      });
      expect(afterReload.status).toBe(200);
      expect((await afterReload.json()).sessions).toEqual([]);

      // 5. Web UI Slot registration + LIFO unmount
      useSlotStore.getState().clear();
      const disposeSlot = registerTerminalWebPlugin({
        registerSlot: (slotId, entry) => useSlotStore.getState().register(slotId, entry),
      });
      expect(
        useSlotStore
          .getState()
          .getSlot("nav.projectViews")
          .some((e) => e.id === "terminal"),
      ).toBe(true);
      await disposeSlot();
      expect(
        useSlotStore
          .getState()
          .getSlot("nav.projectViews")
          .some((e) => e.id === "terminal"),
      ).toBe(false);
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
