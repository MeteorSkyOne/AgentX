import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AuthServiceContract,
  ChatServiceContract,
  Project,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import type {
  TerminalFrame,
  TerminalSessionListResponse,
  TerminalSessionSummary,
} from "../src/schema.ts";
import { createTerminalPlugin, terminalPlugin } from "../src/server/index.ts";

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
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

interface SseStreamHandle {
  frames: TerminalFrame[];
  text(): string;
  waitForText(substr: string, timeoutMs?: number): Promise<void>;
  waitForFrame(
    predicate: (frame: TerminalFrame) => boolean,
    timeoutMs?: number,
  ): Promise<TerminalFrame>;
  waitForClose(timeoutMs?: number): Promise<void>;
  close(): void;
}

function consumeSseResponse(res: Response, abortCtrl: AbortController): SseStreamHandle {
  const frames: TerminalFrame[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let accumulatedText = "";
  let closed = false;

  const done = (async () => {
    const body = res.body;
    if (!body) {
      closed = true;
      return;
    }
    const reader = body.getReader();
    const sseDec = new TextDecoder("utf-8");
    let buf = "";
    try {
      while (true) {
        const { done: eof, value } = await reader.read();
        if (eof) break;
        buf += sseDec.decode(value, { stream: true });
        while (true) {
          const splitIdx = buf.indexOf("\n\n");
          if (splitIdx < 0) break;
          const block = buf.slice(0, splitIdx);
          buf = buf.slice(splitIdx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            const frame = JSON.parse(raw) as TerminalFrame;
            frames.push(frame);
            if (frame.type === "output") {
              const bytes = Buffer.from(frame.data, "base64");
              accumulatedText += decoder.decode(bytes, { stream: true });
            }
          }
        }
      }
    } catch {
      // Aborted or closed.
    } finally {
      closed = true;
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();

  return {
    frames,
    text: () => accumulatedText,
    waitForText: (substr, timeoutMs = 3_000) =>
      waitUntil(() => accumulatedText.includes(substr), timeoutMs),
    waitForFrame: async (predicate, timeoutMs = 3_000) => {
      await waitUntil(() => frames.some(predicate), timeoutMs);
      const found = frames.find(predicate);
      if (!found) throw new Error("Frame not found");
      return found;
    },
    waitForClose: async (timeoutMs = 3_000) => {
      await waitUntil(() => closed, timeoutMs);
      await done;
    },
    close: () => {
      abortCtrl.abort();
    },
  };
}

function createHarness(options: {
  workspaces: Workspace[];
  projects: Project[];
  memberships: Record<string, string[]>;
  adminMemberships?: Record<string, string[]>;
  activeUser: { current: User | null };
  plugin?: ReturnType<typeof createTerminalPlugin>;
}) {
  const host = createTestHost();
  const wsMap = new Map(options.workspaces.map((w) => [w.id, w]));
  const prjMap = new Map(options.projects.map((p) => [p.id, p]));

  const chatStub: ChatServiceContract = {
    getWorkspace: (id) => wsMap.get(id) ?? null,
    listWorkspaces: (orgId) => options.workspaces.filter((w) => w.orgId === orgId),
    getProject: (id) => prjMap.get(id) ?? null,
    listProjects: (orgId) => options.projects.filter((p) => p.orgId === orgId),
    getChannel: () => null,
    listChannels: () => [],
    getThread: () => null,
    listThreads: () => [],
    resolveConversationOrgId: () => null,
    resolveConversationProject: () => null,
  };

  const authStub: AuthServiceContract = {
    isOrgMember: (userId, orgId) => (options.memberships[userId] ?? []).includes(orgId),
    isOrgAdmin: (userId, orgId) =>
      ((options.adminMemberships ?? options.memberships)[userId] ?? []).includes(orgId),
    listOrganizationsForUser: () => [],
  };

  host.engine.provideHostService("chat", chatStub);
  host.engine.provideHostService("auth", authStub);
  host.engine.register(options.plugin ?? terminalPlugin);

  const app = new Hono();
  app.route(
    "/api/plugins",
    host.routers.createDispatcher(async (c, next) => {
      const user = options.activeUser.current;
      if (!user) return c.json({ error: "unauthorized" }, 401);
      (c as unknown as { set: (k: string, v: unknown) => void }).set("user", user);
      await next();
    }),
  );

  return { host, app };
}

describe("@agentx/plugin-terminal (North Star #1 TDD)", () => {
  test("supports native Bun PTY lifecycle, resize sync, lossless reconnect, org/workspace isolation, and session-wide process cleanup on stop", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-term-test-"));
    const wsADir = join(base, "ws-a");
    const wsBDir = join(base, "ws-b");
    mkdirSync(wsADir, { recursive: true });
    mkdirSync(wsBDir, { recursive: true });
    const now = Date.now();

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

    const wsA: Workspace = {
      id: "ws_a",
      orgId: "org_a",
      type: "local",
      name: "WS A",
      path: wsADir,
      config: {},
      createdBy: userA.id,
      createdAt: now,
      updatedAt: now,
    };
    const wsA2: Workspace = {
      id: "ws_a2",
      orgId: "org_a",
      type: "local",
      name: "WS A2",
      path: wsBDir,
      config: {},
      createdBy: userA.id,
      createdAt: now,
      updatedAt: now,
    };
    const wsMissing: Workspace = {
      id: "ws_missing",
      orgId: "org_a",
      type: "local",
      name: "Missing WS",
      path: join(base, "does-not-exist"),
      config: {},
      createdBy: userA.id,
      createdAt: now,
      updatedAt: now,
    };
    const prjA: Project = {
      id: "prj_a",
      orgId: "org_a",
      name: "Prj A",
      workspaceId: wsA.id,
      createdBy: userA.id,
      createdAt: now,
      updatedAt: now,
    };

    const activeUser: { current: User | null } = { current: userA };
    const { host, app } = createHarness({
      workspaces: [wsA, wsA2, wsMissing],
      projects: [prjA],
      memberships: { usr_a: ["org_a"], usr_b: ["org_b"] },
      activeUser,
      plugin: createTerminalPlugin({
        shell: "/bin/sh",
        maxSessionsPerWorkspace: 2,
      }),
    });

    const headers = { "content-type": "application/json" };

    try {
      const started = await host.engine.startAll();
      expect(started.failed).toEqual([]);

      // 1. Project workspace lookup & cross-org/unauth guards
      const prjRes = await app.request("/api/plugins/terminal/projects/prj_a/workspace");
      expect(prjRes.status).toBe(200);
      expect(((await prjRes.json()) as { workspace: { id: string } }).workspace.id).toBe("ws_a");

      activeUser.current = null;
      expect((await app.request("/api/plugins/terminal/workspaces/ws_a/sessions")).status).toBe(
        401,
      );
      activeUser.current = userB;
      expect((await app.request("/api/plugins/terminal/workspaces/ws_a/sessions")).status).toBe(
        403,
      );
      expect((await app.request("/api/plugins/terminal/projects/prj_a/workspace")).status).toBe(
        403,
      );
      activeUser.current = userA;

      // Missing workspace directory rejected cleanly
      const missingRes = await app.request("/api/plugins/terminal/workspaces/ws_missing/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(missingRes.status).toBe(400);

      // 2. Create PTY session in ws_a
      const createRes = await app.request("/api/plugins/terminal/workspaces/ws_a/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Main Shell", cols: 90, rows: 28 }),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as { session: TerminalSessionSummary }).session;
      expect(created.workspaceId).toBe("ws_a");
      expect(created.orgId).toBe("org_a");
      expect(created.title).toBe("Main Shell");
      expect(created.status).toBe("running");
      expect(created.cols).toBe(90);
      expect(created.rows).toBe(28);
      expect(created.cwd).toBe(realpathSync(wsADir));

      // Cross-workspace isolation (same org, ws_a2 cannot see or touch ws_a's session!)
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_a2/sessions/${created.id}/input`, {
            method: "POST",
            headers,
            body: JSON.stringify({ data: "echo leaked\n" }),
          })
        ).status,
      ).toBe(404);
      expect(
        (await app.request(`/api/plugins/terminal/workspaces/ws_a2/sessions/${created.id}/stream`))
          .status,
      ).toBe(404);
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_a2/sessions/${created.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(404);

      // Cross-org isolation on session routes
      activeUser.current = userB;
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/input`, {
            method: "POST",
            headers,
            body: JSON.stringify({ data: "echo nope\n" }),
          })
        ).status,
      ).toBe(403);
      activeUser.current = userA;

      // 3. Rename session & list sessions
      const renameRes = await app.request(
        `/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ title: "Build Runner" }),
        },
      );
      expect(renameRes.status).toBe(200);
      expect(((await renameRes.json()) as { session: TerminalSessionSummary }).session.title).toBe(
        "Build Runner",
      );

      const listRes = await app.request("/api/plugins/terminal/workspaces/ws_a/sessions");
      expect(listRes.status).toBe(200);
      expect(((await listRes.json()) as TerminalSessionListResponse).sessions.length).toBe(1);

      // 4. Attach SSE stream, verify cwd + interactive input + resize sync
      const abort1 = new AbortController();
      const streamRes1 = await app.request(
        `/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/stream`,
        { signal: abort1.signal },
      );
      expect(streamRes1.status).toBe(200);
      const s1 = consumeSseResponse(streamRes1, abort1);
      const ready1 = await s1.waitForFrame((f) => f.type === "ready");
      expect(ready1.type === "ready" && ready1.session.id).toBe(created.id);

      const pwdWrite = await app.request(
        `/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/input`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ data: "pwd; printf '%s_%s\\n' MARKER 1\n" }),
        },
      );
      expect(pwdWrite.status).toBe(200);
      await s1.waitForText("MARKER_1");
      expect(s1.text()).toContain(realpathSync(wsADir));

      // Resize PTY and verify live `resized` frame + real `stty size` inside PTY
      const resizeRes = await app.request(
        `/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/resize`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ cols: 132, rows: 42 }),
        },
      );
      expect(resizeRes.status).toBe(200);
      await s1.waitForFrame((f) => f.type === "resized" && f.cols === 132 && f.rows === 42);
      await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/input`, {
        method: "POST",
        headers,
        body: JSON.stringify({ data: "stty size; printf '%s_%s\\n' RESIZED OK\n" }),
      });
      await s1.waitForText("RESIZED_OK");
      expect(s1.text()).toContain("42 132");

      // Input size limit (413) & invalid base64 (400) & invalid resize (400)
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/input`, {
            method: "POST",
            headers,
            body: JSON.stringify({ data: "x".repeat(65 * 1024) }),
          })
        ).status,
      ).toBe(413);
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/input`, {
            method: "POST",
            headers,
            body: JSON.stringify({ data: "!!!not-base64!!!", encoding: "base64" }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/resize`, {
            method: "POST",
            headers,
            body: JSON.stringify({ cols: 2, rows: 2 }),
          })
        ).status,
      ).toBe(400);

      // 5. Disconnect s1, emit output while detached, reconnect with afterSeq -> lossless incremental replay!
      const lastSeq1 = Math.max(
        0,
        ...s1.frames.filter((f) => f.type === "output").map((f) => f.seq),
      );
      expect(lastSeq1).toBeGreaterThan(0);
      s1.close();
      await s1.waitForClose();

      await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/input`, {
        method: "POST",
        headers,
        body: JSON.stringify({ data: "printf '%s_%s\\n' MISSED WHILE_DETACHED\n" }),
      });
      await Bun.sleep(150);

      const abort2 = new AbortController();
      const streamRes2 = await app.request(
        `/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/stream?afterSeq=${lastSeq1}`,
        { signal: abort2.signal },
      );
      expect(streamRes2.status).toBe(200);
      const s2 = consumeSseResponse(streamRes2, abort2);
      const ready2 = await s2.waitForFrame((f) => f.type === "ready");
      expect(ready2.type === "ready" && ready2.historyTruncated).toBe(false);
      await s2.waitForText("MISSED_WHILE_DETACHED");
      // Must NOT replay earlier MARKER_1 that was already before lastSeq1!
      expect(s2.text()).not.toContain("MARKER_1");

      // 6. Per-workspace active session limit (max 2) + natural exit frees slot
      const create2 = await app.request("/api/plugins/terminal/workspaces/ws_a/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Second Shell" }),
      });
      expect(create2.status).toBe(201);
      const s2Summary = ((await create2.json()) as { session: TerminalSessionSummary }).session;

      const create3 = await app.request("/api/plugins/terminal/workspaces/ws_a/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Third Shell" }),
      });
      expect(create3.status).toBe(409);

      // Exit second shell naturally via base64 input ("exit 7\n")
      const abortExit = new AbortController();
      const exitStream = consumeSseResponse(
        await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${s2Summary.id}/stream`, {
          signal: abortExit.signal,
        }),
        abortExit,
      );
      await exitStream.waitForFrame((f) => f.type === "ready");
      await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${s2Summary.id}/input`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          data: Buffer.from("echo BYE_EXIT; exit 7\n").toString("base64"),
          encoding: "base64",
        }),
      });
      const exitFrame = await exitStream.waitForFrame((f) => f.type === "exit");
      expect(exitFrame.type === "exit" && exitFrame.exitCode).toBe(7);
      await exitStream.waitForClose();

      // Writing/resizing exited session returns 409
      expect(
        (
          await app.request(
            `/api/plugins/terminal/workspaces/ws_a/sessions/${s2Summary.id}/input`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ data: "echo nope\n" }),
            },
          )
        ).status,
      ).toBe(409);

      // Reconnecting to exited session still delivers scrollback + exit frame and closes cleanly
      const abortExitedReattach = new AbortController();
      const reattachExited = consumeSseResponse(
        await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${s2Summary.id}/stream`, {
          signal: abortExitedReattach.signal,
        }),
        abortExitedReattach,
      );
      await reattachExited.waitForText("BYE_EXIT");
      const reattachExitFrame = await reattachExited.waitForFrame((f) => f.type === "exit");
      expect(reattachExitFrame.type === "exit" && reattachExitFrame.exitCode).toBe(7);
      await reattachExited.waitForClose();

      // 7. Spawn a job-control background grandchild (`sleep 30 &`) inside session 1, then stopPlugin -> BOTH shell & grandchild MUST be dead!
      await app.request(`/api/plugins/terminal/workspaces/ws_a/sessions/${created.id}/input`, {
        method: "POST",
        headers,
        body: JSON.stringify({ data: "sleep 30 & printf 'SHELLPID=%s BGPID=%s\\n' $$ $!\n" }),
      });
      await waitUntil(() => /SHELLPID=\d+\s+BGPID=\d+/.test(s2.text()), 3_000);
      const match = s2.text().match(/SHELLPID=(\d+)\s+BGPID=(\d+)/);
      expect(match).not.toBeNull();
      const shellPid = Number(match?.[1] ?? 0);
      const bgPid = Number(match?.[2] ?? 0);
      expect(isPidAlive(shellPid)).toBe(true);
      expect(isPidAlive(bgPid)).toBe(true);

      // Stop plugin while SSE stream s2 is still attached!
      await host.engine.stopPlugin("@agentx/plugin-terminal");
      await s2.waitForClose();

      await waitUntil(() => !isPidAlive(shellPid) && !isPidAlive(bgPid), 2_000);
      expect(isPidAlive(shellPid)).toBe(false);
      expect(isPidAlive(bgPid)).toBe(false);

      // LIFO route unmount verified
      expect((await app.request("/api/plugins/terminal/workspaces/ws_a/sessions")).status).toBe(
        404,
      );
    } finally {
      await host.engine.shutdownAll().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("signals historyTruncated when ring buffer evicts old seqs and reaps idle detached sessions", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-term-ring-"));
    const now = Date.now();
    const userA: User = {
      id: "usr_a",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const wsA: Workspace = {
      id: "ws_ring",
      orgId: "org_a",
      type: "local",
      name: "Ring WS",
      path: base,
      config: {},
      createdBy: userA.id,
      createdAt: now,
      updatedAt: now,
    };

    const { host, app } = createHarness({
      workspaces: [wsA],
      projects: [],
      memberships: { usr_a: ["org_a"] },
      activeUser: { current: userA },
      plugin: createTerminalPlugin({
        shell: "/bin/sh",
        maxReplayBytes: 512,
        idleTimeoutMs: 250,
        reaperIntervalMs: 50,
      }),
    });

    const headers = { "content-type": "application/json" };
    try {
      await host.engine.startAll();
      const createRes = await app.request("/api/plugins/terminal/workspaces/ws_ring/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(createRes.status).toBe(201);
      const session = ((await createRes.json()) as { session: TerminalSessionSummary }).session;

      // Write > 2 KiB across multiple lines to overflow 512-byte ring buffer
      await app.request(`/api/plugins/terminal/workspaces/ws_ring/sessions/${session.id}/input`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          data: "i=0; while [ $i -lt 40 ]; do echo LINE_$i-PADDING-0123456789ABCDEF; i=$((i+1)); done; printf '%s_%s\\n' TAIL END\n",
        }),
      });
      await Bun.sleep(200);

      // Reattach with stale afterSeq=1 -> MUST report historyTruncated=true and include TAIL_END
      const abort = new AbortController();
      const stream = consumeSseResponse(
        await app.request(
          `/api/plugins/terminal/workspaces/ws_ring/sessions/${session.id}/stream?afterSeq=1`,
          { signal: abort.signal },
        ),
        abort,
      );
      const ready = await stream.waitForFrame((f) => f.type === "ready");
      expect(ready.type === "ready" && ready.historyTruncated).toBe(true);
      await stream.waitForText("TAIL_END");
      stream.close();
      await stream.waitForClose();

      // Now detached and idle -> idle reaper should terminate and remove it within ~500ms!
      await waitUntil(async () => {
        const res = await app.request("/api/plugins/terminal/workspaces/ws_ring/sessions");
        const body = (await res.json()) as TerminalSessionListResponse;
        return body.sessions.every((s) => s.status !== "running");
      }, 2_000);
    } finally {
      await host.engine.shutdownAll().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("D-37 regressions: enforces org owner/admin role, per-user session isolation, and rejects control chars on rename", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-term-d37-"));
    mkdirSync(base, { recursive: true });
    const now = Date.now();
    const adminA: User = {
      id: "usr_admin_a",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const adminA2: User = {
      id: "usr_admin_a2",
      username: "charlie",
      displayName: "Charlie",
      createdAt: now,
      updatedAt: now,
    };
    const memberA: User = {
      id: "usr_member_a",
      username: "dave",
      displayName: "Dave",
      createdAt: now,
      updatedAt: now,
    };
    const ws: Workspace = {
      id: "ws_d37",
      orgId: "org_d37",
      type: "local",
      name: "D37 WS",
      path: base,
      config: {},
      createdBy: adminA.id,
      createdAt: now,
      updatedAt: now,
    };
    const prj: Project = {
      id: "prj_d37",
      orgId: "org_d37",
      name: "D37 Prj",
      workspaceId: ws.id,
      createdBy: adminA.id,
      createdAt: now,
      updatedAt: now,
    };

    const activeUser: { current: User | null } = { current: adminA };
    const { host, app } = createHarness({
      workspaces: [ws],
      projects: [prj],
      memberships: {
        usr_admin_a: ["org_d37"],
        usr_admin_a2: ["org_d37"],
        usr_member_a: ["org_d37"],
      },
      adminMemberships: {
        usr_admin_a: ["org_d37"],
        usr_admin_a2: ["org_d37"],
        usr_member_a: [],
      },
      activeUser,
      plugin: createTerminalPlugin({ shell: "/bin/sh" }),
    });

    const headers = { "content-type": "application/json" };
    try {
      await host.engine.startAll();

      // Admin A creates a session
      const createRes = await app.request("/api/plugins/terminal/workspaces/ws_d37/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Alice Shell" }),
      });
      expect(createRes.status).toBe(201);
      const aliceSession = ((await createRes.json()) as { session: TerminalSessionSummary })
        .session;

      // Control characters rejected on HTTP PATCH rename (0x07, \n, 0x1b, 0x7f)
      for (const badTitle of ["bad\x07title", "bad\ntitle", "bad\x1btitle", "bad\x7ftitle"]) {
        const badRename = await app.request(
          `/api/plugins/terminal/workspaces/ws_d37/sessions/${aliceSession.id}`,
          { method: "PATCH", headers, body: JSON.stringify({ title: badTitle }) },
        );
        expect(badRename.status).toBe(400);
      }

      // Org member (same org, non-admin) gets 403 across all HTTP routes
      activeUser.current = memberA;
      expect((await app.request("/api/plugins/terminal/projects/prj_d37/workspace")).status).toBe(
        403,
      );
      expect((await app.request("/api/plugins/terminal/workspaces/ws_d37/sessions")).status).toBe(
        403,
      );
      expect(
        (
          await app.request("/api/plugins/terminal/workspaces/ws_d37/sessions", {
            method: "POST",
            headers,
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(
            `/api/plugins/terminal/workspaces/ws_d37/sessions/${aliceSession.id}/input`,
            { method: "POST", headers, body: JSON.stringify({ data: "id\n" }) },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_d37/sessions/${aliceSession.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(403);

      // Second admin in the same org (Charlie) cannot list, input, rename, stream, or delete Alice's session
      activeUser.current = adminA2;
      const charlieList = (await (
        await app.request("/api/plugins/terminal/workspaces/ws_d37/sessions")
      ).json()) as TerminalSessionListResponse;
      expect(charlieList.sessions).toEqual([]);
      expect(
        (
          await app.request(
            `/api/plugins/terminal/workspaces/ws_d37/sessions/${aliceSession.id}/input`,
            { method: "POST", headers, body: JSON.stringify({ data: "id\n" }) },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_d37/sessions/${aliceSession.id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ title: "Hijacked" }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await app.request(`/api/plugins/terminal/workspaces/ws_d37/sessions/${aliceSession.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(404);
    } finally {
      await host.engine.shutdownAll().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });
});
