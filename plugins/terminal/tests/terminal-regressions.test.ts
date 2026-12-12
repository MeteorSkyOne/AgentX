import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace } from "@agentx/plugin-sdk";
import type { TerminalFrame, TerminalSessionSummary } from "../src/schema.ts";
import { TerminalManager } from "../src/server/manager.ts";
import { SSE_KEEPALIVE_MS } from "../src/server/routes.ts";
import {
  applyRunningResize,
  mergeTerminalSession,
  reconcileSessionList,
} from "../src/web/state.ts";
import { stripAnsiStreaming } from "../src/web/stream.ts";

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

function makeWorkspace(path: string, id = "ws_reg"): Workspace {
  const now = Date.now();
  return {
    id,
    orgId: "org_reg",
    type: "local",
    name: "Regression WS",
    path,
    config: {},
    createdBy: "usr_reg",
    createdAt: now,
    updatedAt: now,
  };
}

describe("@agentx/plugin-terminal R1 regressions (server)", () => {
  test("P1 #1: idle reaper does not kill session B that reconnected while session A was in SIGTERM grace", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-term-r1-reaper-"));
    const ws = makeWorkspace(base, "ws_reaper");
    const manager = new TerminalManager({
      shell: "/bin/sh",
      idleTimeoutMs: 450,
      reaperIntervalMs: 650,
    });

    try {
      const a = manager.createSession(ws, { title: "A" });
      const b = manager.createSession(ws, { title: "B" });

      // Run a process in session A that ignores SIGTERM/SIGHUP so A spends the full 250ms grace window.
      manager.writeInput(
        ws,
        a.id,
        'exec python3 -c "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); signal.signal(signal.SIGHUP, signal.SIG_IGN); time.sleep(5)"\n',
      );
      // Wait for A & B to become idle and for the 650ms reaper tick to start terminating A (~700ms).
      await Bun.sleep(720);

      // Reconnect B during A's 250ms SIGTERM grace period and run a command.
      let outputB = "";
      const subB = manager.subscribeSession(ws, b.id, 0, (frame: TerminalFrame) => {
        if (frame.type === "output") {
          outputB += Buffer.from(frame.data, "base64").toString("utf8");
        }
      });
      manager.writeInput(ws, b.id, "printf '%s_%s\\n' RECONNECTED STILL_ALIVE\n");
      await waitUntil(() => outputB.includes("RECONNECTED_STILL_ALIVE"), 2_000);

      // Wait for A to finish terminating and reaper loop to complete.
      await waitUntil(() => {
        const list = manager.listSessions(ws);
        return list.find((s) => s.id === a.id)?.status === "exited";
      }, 2_000);
      await Bun.sleep(150);

      const listAfter = manager.listSessions(ws);
      const bAfter = listAfter.find((s) => s.id === b.id);
      expect(bAfter?.status).toBe("running");

      // B must still accept commands after reaper finished.
      manager.writeInput(ws, b.id, "printf '%s_%s\\n' AFTER REAP_OK\n");
      await waitUntil(() => outputB.includes("AFTER_REAP_OK"), 2_000);

      subB.unsubscribe();
    } finally {
      await manager.drain();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("P1 #2: deleting, draining, or disposing an already-exited session emits zero process.kill signals", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-term-r1-sigkill-"));
    const ws = makeWorkspace(base, "ws_sigkill");

    const runScenario = async (action: "delete" | "drain" | "disposeSync") => {
      const manager = new TerminalManager({
        shell: "/bin/sh",
        idleTimeoutMs: 60_000,
        reaperIntervalMs: 60_000,
      });
      try {
        const s = manager.createSession(ws, { title: action });
        manager.writeInput(ws, s.id, "exit 0\n");

        await waitUntil(() => {
          const found = manager.listSessions(ws).find((item) => item.id === s.id);
          return found?.status === "exited";
        }, 2_000);
        // Let natural exit settle completely.
        await Bun.sleep(50);

        const killCalls: Array<{ pid: number; signal: string | number | undefined }> = [];
        const origKill = process.kill;
        process.kill = ((pid: number, signal?: string | number) => {
          killCalls.push({ pid, signal });
          return true;
        }) as typeof process.kill;

        try {
          if (action === "delete") {
            await manager.deleteSession(ws, s.id);
          } else if (action === "drain") {
            await manager.drain();
          } else {
            manager.disposeSync();
          }
        } finally {
          process.kill = origKill;
        }

        expect(killCalls).toEqual([]);
      } finally {
        await manager.drain();
      }
    };

    try {
      await runScenario("delete");
      await runScenario("drain");
      await runScenario("disposeSync");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("P2 #1: single PTY output exceeding maxReplayBytes is delivered intact to live subscribers and marks historyTruncated=true", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-term-r1-ring-"));
    const ws = makeWorkspace(base, "ws_ring_exact");
    const manager = new TerminalManager({
      shell: "/bin/sh",
      maxReplayBytes: 512,
      idleTimeoutMs: 60_000,
      reaperIntervalMs: 60_000,
    });

    try {
      const s = manager.createSession(ws, { title: "RingExact" });
      const liveChunks: Uint8Array[] = [];
      let liveText = "";
      const sub = manager.subscribeSession(ws, s.id, 0, (frame: TerminalFrame) => {
        if (frame.type === "output") {
          const bytes = Buffer.from(frame.data, "base64");
          liveChunks.push(bytes);
          liveText += bytes.toString("utf8");
        }
      });

      // Emit a deterministic 1024-byte single write() burst via Python with computed markers (avoids PTY echo match).
      manager.writeInput(
        ws,
        s.id,
        "python3 -c \"import os; os.write(1, b'HE'+b'AD_' + b'X'*1014 + b'_TA'+b'IL\\n')\"\n",
      );
      await waitUntil(() => liveText.includes("_TAIL"), 2_000);

      // Extract the exact 1024-byte burst from live stream (must NOT be truncated to 512 bytes!)
      const startIdx = liveText.indexOf("HEAD_");
      const endIdx = liveText.indexOf("_TAIL");
      expect(startIdx).toBeGreaterThanOrEqual(0);
      expect(endIdx).toBeGreaterThan(startIdx);
      const burst = liveText.slice(startIdx, endIdx + "_TAIL".length);
      expect(burst.length).toBe(1024);
      expect(burst).toBe(`HEAD_${"X".repeat(1014)}_TAIL`);

      // Reconnecting client requesting from beginning (afterSeq=0) must see historyTruncated=true and <= 512 bytes!
      const reattach = manager.subscribeSession(ws, s.id, 0, () => {});
      expect(reattach.snapshot.historyTruncated).toBe(true);
      const replayBytes = reattach.snapshot.history.reduce(
        (sum, entry) => sum + Buffer.from(entry.data, "base64").byteLength,
        0,
      );
      expect(replayBytes).toBeLessThanOrEqual(512);
      expect(replayBytes).toBeGreaterThanOrEqual(384);

      reattach.unsubscribe();
      sub.unsubscribe();
    } finally {
      await manager.drain();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("R3 polish: single 522-byte PTY write in 512-byte window retains >= 384 bytes and complete tail marker", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-term-r3-522-"));
    const ws = makeWorkspace(base, "ws_ring_522");
    const manager = new TerminalManager({
      shell: "/bin/sh",
      maxReplayBytes: 512,
      idleTimeoutMs: 60_000,
      reaperIntervalMs: 60_000,
    });

    try {
      const s = manager.createSession(ws, { title: "Ring522" });
      let liveText = "";
      const sub = manager.subscribeSession(ws, s.id, 0, (frame: TerminalFrame) => {
        if (frame.type === "output") {
          liveText += Buffer.from(frame.data, "base64").toString("utf8");
        }
      });

      // Single 522-byte write: "HEAD522_" (8B) + 505 'Z' + "_TAIL_END" (9B) = 522B
      manager.writeInput(
        ws,
        s.id,
        "python3 -c \"import os; os.write(1, b'HE'+b'AD522_' + b'Z'*505 + b'_TAIL'+b'_END\\n')\"\n",
      );
      await waitUntil(() => liveText.includes("_TAIL_END"), 2_000);
      expect(liveText).toContain("HEAD522_");

      const reattach = manager.subscribeSession(ws, s.id, 0, () => {});
      expect(reattach.snapshot.historyTruncated).toBe(true);
      const replayText = reattach.snapshot.history
        .map((e) => Buffer.from(e.data, "base64").toString("utf8"))
        .join("");
      const replayBytes = reattach.snapshot.history.reduce(
        (sum, e) => sum + Buffer.from(e.data, "base64").byteLength,
        0,
      );
      expect(replayBytes).toBeGreaterThanOrEqual(384);
      expect(replayBytes).toBeLessThanOrEqual(512);
      expect(replayText).toContain("_TAIL_END");

      reattach.unsubscribe();
      sub.unsubscribe();
    } finally {
      await manager.drain();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("P2 #3: SSE keepalive interval stays below Bun default 10s idleTimeout", () => {
    expect(SSE_KEEPALIVE_MS).toBeGreaterThanOrEqual(1_000);
    expect(SSE_KEEPALIVE_MS).toBeLessThanOrEqual(5_000);
  });

  test("R2 P2 #1: escalating to SIGKILL after SIGTERM grace does not signal child PID that already exited and was reaped", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-term-r2-grace-"));
    const ws = makeWorkspace(base, "ws_grace");
    const pidFile = join(base, "child.pid");
    const manager = new TerminalManager({
      shell: "/bin/sh",
      idleTimeoutMs: 60_000,
      reaperIntervalMs: 60_000,
    });

    try {
      const s = manager.createSession(ws, { title: "GraceChild" });
      // Parent replaces shell, ignores HUP/TERM, forks a child that exits cleanly on SIGTERM,
      // and reaps the child via waitpid() while parent stays alive until SIGKILL.
      const pyScript = [
        "import os, signal, sys, time",
        "signal.signal(signal.SIGHUP, signal.SIG_IGN)",
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
        "pid = os.fork()",
        "if pid == 0:",
        "    signal.signal(signal.SIGHUP, signal.SIG_IGN)",
        "    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))",
        "    time.sleep(30)",
        "    os._exit(0)",
        `open(${JSON.stringify(pidFile)}, 'w').write(str(pid))`,
        "os.waitpid(pid, 0)",
        "time.sleep(30)",
      ].join("\n");
      const b64 = Buffer.from(pyScript, "utf8").toString("base64");
      manager.writeInput(
        ws,
        s.id,
        `exec python3 -c "import base64; exec(base64.b64decode('${b64}'))"\n`,
      );

      await waitUntil(
        () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0,
        3_000,
      );
      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(0);
      expect(existsSync(`/proc/${childPid}`)).toBe(true);

      const killRecords: Array<{
        pid: number;
        signal: string | number | undefined;
        existedAtCall: boolean;
      }> = [];
      const origKill = process.kill;
      process.kill = ((pid: number, signal?: string | number) => {
        const existedAtCall = pid > 0 ? existsSync(`/proc/${pid}`) : true;
        killRecords.push({ pid, signal, existedAtCall });
        return origKill(pid, signal);
      }) as typeof process.kill;

      try {
        await manager.deleteSession(ws, s.id);
      } finally {
        process.kill = origKill;
      }

      // Child exited and was reaped during SIGTERM grace -> MUST NOT receive SIGKILL after disappearing!
      const staleChildKills = killRecords.filter(
        (r) => r.pid === childPid && r.signal === "SIGKILL" && !r.existedAtCall,
      );
      expect(staleChildKills).toEqual([]);
      expect(existsSync(`/proc/${childPid}`)).toBe(false);
    } finally {
      await manager.drain();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

function makeSummary(overrides: Partial<TerminalSessionSummary> = {}): TerminalSessionSummary {
  const now = Date.now();
  return {
    id: "trm_1",
    orgId: "org_1",
    workspaceId: "ws_1",
    title: "Terminal 1",
    shell: "/bin/sh",
    cwd: "/tmp",
    status: "running",
    cols: 80,
    rows: 24,
    exitCode: null,
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
    exitedAt: null,
    latestSeq: 1,
    ...overrides,
  };
}

describe("@agentx/plugin-terminal R1 regressions (web state & ANSI)", () => {
  test("P2 #2 Scenario A: delayed initial empty GET /sessions preserves newly created terminal", () => {
    const created = makeSummary({ id: "trm_new", title: "Terminal 1" });
    const reconciled = reconcileSessionList([created], [], new Set([created.id]), new Set());
    expect(reconciled.map((s) => s.id)).toEqual(["trm_new"]);
  });

  test("P2 #2 Scenario B: stale resize or ready response never regresses SSE-confirmed exited session back to running", () => {
    const exited = makeSummary({
      id: "trm_exit",
      status: "exited",
      exitCode: 7,
      exitedAt: 1000,
      latestSeq: 12,
    });
    const afterResize = applyRunningResize(exited, 120, 40);
    expect(afterResize.status).toBe("exited");
    expect(afterResize.exitCode).toBe(7);
    expect(afterResize.cols).toBe(80);

    const staleRunning = makeSummary({
      id: "trm_exit",
      status: "running",
      exitCode: null,
      exitedAt: null,
      latestSeq: 8,
    });
    const merged = mergeTerminalSession(exited, staleRunning);
    expect(merged.status).toBe("exited");
    expect(merged.exitCode).toBe(7);
    expect(merged.latestSeq).toBe(12);
  });

  test("Cross-frame ANSI stripping removes CSI and OSC sequences split across PTY frames", () => {
    const p1 = stripAnsiStreaming("A\x1b[", "");
    expect(p1.text).toBe("A");
    expect(p1.carry).toBe("\x1b[");

    const p2 = stripAnsiStreaming("31mRED\x1b[0m\x1b]0;title", p1.carry);
    expect(p2.text).toBe("RED");
    expect(p2.carry).toBe("\x1b]0;title");

    const p3 = stripAnsiStreaming("\x07B\r", p2.carry);
    expect(p3.text).toBe("B");
    expect(p3.carry).toBe("");

    const p4 = stripAnsiStreaming("\nC", p3.carry);
    expect(p4.text).toBe("\nC");
    expect(p4.carry).toBe("");
  });
});
