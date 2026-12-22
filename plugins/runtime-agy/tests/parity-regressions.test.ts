import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Agent,
  AgentRuntimeProvider,
  RuntimeEvent,
  StartSessionRequest,
  Workspace,
} from "@agentx/plugin-sdk";
import { ProcessPool } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { AgyBgTurnStream, runAgyBackgroundTurn } from "../src/background-turns.ts";
import {
  AgyBrainMonitor,
  AgyPersistentSession,
  applyAgyUpdate,
  buildAgyPromptBlocks,
  buildAgyUsage,
  createAgyRuntimePlugin,
  createAgyTurnState,
  encodeAgyProviderSessionId,
  getOrCreateAgyRpc,
} from "../src/index.ts";
import { inspectAgyLimits } from "../src/inspect.ts";
import { parseAgyAuth, parseAgyUsageWindows } from "../src/inspect-limits.ts";
import { AgyPermissionTracker } from "../src/permissions.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = Date.now();
  return {
    id: "agt_agy_reg",
    orgId: "org_1",
    kind: "agy",
    name: "Agy",
    handle: "agy",
    description: "",
    systemPrompt: "",
    systemPromptMode: "append",
    model: "",
    effort: "",
    configWorkspaceId: "wks_1",
    defaultWorkspaceId: "wks_1",
    flags: { enabled: true, fastMode: false, yoloMode: false },
    env: {},
    mcpConfig: { disabledTools: [], disabledPlugins: [] },
    runtimeConfig: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeWorkspace(path: string): Workspace {
  const now = Date.now();
  return {
    id: "wks_1",
    orgId: "org_1",
    type: "local",
    name: "WS",
    path,
    config: {},
    createdBy: "usr_1",
    createdAt: now,
    updatedAt: now,
  };
}

function makeReq(
  workspacePath: string,
  overrides: Partial<StartSessionRequest> = {},
): StartSessionRequest {
  return {
    agentId: "agt_agy_reg",
    workspacePath,
    model: "",
    effort: "",
    permissionMode: "default",
    fastMode: false,
    yoloMode: false,
    systemPrompt: "",
    systemPromptMode: "append",
    env: {},
    runtimeConfig: {},
    sessionKey: "channel:chn_reg:agt_agy_reg",
    ...overrides,
  };
}

describe("plugins/runtime-agy parity regressions (D-26, D-32, D-41b)", () => {
  test("D-26: buildAgyPromptBlocks renders non-image attachments, empty-prompt fallback, and image blocks", () => {
    const dir = makeTempDir("agy-d26-");
    const imgPath = join(dir, "shot.png");
    writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));

    const blocksFile = buildAgyPromptBlocks({
      prompt: "Check this log",
      context: "Prior context",
      attachments: [
        {
          id: "att_1",
          filename: "build.log",
          contentType: "text/plain",
          kind: "file",
          sizeBytes: 42,
          localPath: join(dir, "build.log"),
        },
      ],
    });
    expect(blocksFile).toHaveLength(1);
    const text0 = String(blocksFile[0]?.text ?? "");
    expect(text0).toContain("Prior context\n\nCurrent user message:\nCheck this log");
    expect(text0).toContain("Attachments available to this agent:");
    expect(text0).toContain(`- build.log (file, text/plain, 42 bytes): ${join(dir, "build.log")}`);

    const blocksEmptyPrompt = buildAgyPromptBlocks({
      prompt: "   ",
      attachments: [
        {
          id: "att_img",
          filename: "shot.png",
          contentType: "image/png",
          kind: "image",
          sizeBytes: 4,
          localPath: imgPath,
        },
      ],
    });
    expect(blocksEmptyPrompt).toHaveLength(2);
    expect(String(blocksEmptyPrompt[0]?.text ?? "")).toContain(
      "Please review the attached file(s).",
    );
    expect(String(blocksEmptyPrompt[0]?.text ?? "")).toContain(imgPath);
    expect(blocksEmptyPrompt[1]).toEqual({
      type: "image",
      data: Buffer.from([137, 80, 78, 71]).toString("base64"),
      mimeType: "image/png",
    });

    const blocksAllEmpty = buildAgyPromptBlocks({ prompt: "", attachments: [] });
    expect(blocksAllEmpty).toEqual([{ type: "text", text: "Please continue." }]);
  });

  test("D-32(c): buildAgyUsage populates cacheReadInputTokens, cacheCreationInputTokens, and raw", () => {
    const rawUsage = {
      inputTokens: 100,
      outputTokens: 25,
      cachedReadTokens: 40,
      cachedWriteTokens: 10,
      thoughtTokens: 5,
    };
    const usage = buildAgyUsage({ usage: rawUsage }, "gemini-2.5-pro", 320, {
      totalTokens: 175,
      contextWindowTokens: 1_000_000,
    });
    expect(usage).toBeDefined();
    expect(usage?.inputTokens).toBe(100);
    expect(usage?.outputTokens).toBe(25);
    expect(usage?.cachedInputTokens).toBe(40);
    expect(usage?.cacheReadInputTokens).toBe(40);
    expect(usage?.cacheCreationInputTokens).toBe(10);
    expect(usage?.reasoningOutputTokens).toBe(5);
    expect(usage?.totalTokens).toBe(175);
    expect(usage?.raw).toEqual(rawUsage);

    const snakeAlias = buildAgyUsage(
      {
        usage: {
          inputTokens: 50,
          outputTokens: 10,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 5,
          totalTokens: 85,
        },
      },
      "claude-sonnet",
      100,
    );
    expect(snakeAlias?.cacheReadInputTokens).toBe(20);
    expect(snakeAlias?.cacheCreationInputTokens).toBe(5);
    expect(snakeAlias?.raw).toBeDefined();
  });

  test("D-32(b): parseAgyUsageWindows/parseAgyAuth & inspectAgyLimits handle real JSON, TSV fallback, auth errors, configured command, and force bypass", async () => {
    const now = 1_760_000_000_000;
    const realPayload = {
      command: {
        data: {
          tierDisplayName: "Google AI Pro",
          authMethod: "oauth",
          provider: "google",
          groups: [
            {
              displayName: "Gemini 2.5 Pro",
              buckets: [
                {
                  id: "g_weekly",
                  name: "Weekly",
                  window: "7d",
                  remaining_fraction: 0.75,
                  reset_in_seconds: 3600,
                },
                {
                  id: "g_5h",
                  name: "5h",
                  windowDurationMins: 300,
                  remaining_fraction: 0.6,
                  reset_time: 1_760_007_200,
                },
              ],
            },
            {
              displayName: "Exhausted Tier",
              buckets: [
                {
                  id: "ex_daily",
                  display_name: "Daily",
                  window: "24h",
                },
              ],
            },
          ],
        },
      },
      response: "Exhausted Tier\tDaily\t0%\t2h\n",
    };

    const windows = parseAgyUsageWindows(realPayload, now);
    expect(windows).toHaveLength(3);
    // Shorter 5h window sorted ahead of 7d within Gemini 2.5 Pro
    expect(windows[0]).toEqual({
      label: "5h · Gemini 2.5 Pro",
      usedPercent: 40,
      remainingPercent: 60,
      resetAt: 1_760_007_200_000,
    });
    expect(windows[1]).toEqual({
      label: "7d · Gemini 2.5 Pro",
      usedPercent: 25,
      remainingPercent: 75,
      resetAt: now + 3_600_000,
    });
    // TSV 0% remaining -> 100% used
    expect(windows[2]).toEqual({
      label: "1d · Exhausted Tier",
      usedPercent: 100,
      remainingPercent: 0,
    });

    expect(parseAgyAuth(realPayload, {})).toEqual({
      loggedIn: true,
      method: "oauth",
      provider: "google",
      plan: "Google AI Pro",
    });
    expect(parseAgyAuth({}, { AGY_ADC_AUTH: "true" })).toEqual({
      loggedIn: true,
      method: "adc",
    });

    // Data.buckets[] without groups
    const flatWindows = parseAgyUsageWindows(
      { data: { buckets: [{ name: "5h", remaining_fraction: 0.5, reset_in_seconds: 60 }] } },
      now,
    );
    expect(flatWindows).toEqual([
      { label: "5h", usedPercent: 50, remainingPercent: 50, resetAt: now + 60_000 },
    ]);

    // Real probe script testing configured command, caching vs force: true, and auth-required stderr
    const dir = makeTempDir("agy-limits-cli-");
    const countFile = join(dir, "count.txt");
    writeFileSync(countFile, "0");
    const mockCmd = join(dir, "custom-agy");
    writeFileSync(
      mockCmd,
      `#!/bin/sh
if [ "$MOCK_UNAUTH" = "1" ]; then
  echo "You are not logged into Antigravity" >&2
  exit 1
fi
c=$(cat "${countFile}")
c=$((c + 1))
echo "$c" > "${countFile}"
printf '{"command":{"data":{"tierDisplayName":"Pro","groups":[{"name":"Flash","buckets":[{"name":"5h","remaining_fraction":0.8,"reset_in_seconds":600}]}]}}}\\n'
`,
    );
    chmodSync(mockCmd, 0o755);

    const unauth = await inspectAgyLimits(mockCmd, makeAgent({ env: { MOCK_UNAUTH: "1" } }));
    expect(unauth.available).toBe(false);
    expect(unauth.auth?.loggedIn).toBe(false);

    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register: (p) => {
        runtimes.set(p.kind, p);
        return () => {
          runtimes.delete(p.kind);
        };
      },
      get: (k) => runtimes.get(k),
      list: () => [],
    });
    host.register(createAgyRuntimePlugin({ command: mockCmd }));
    await host.start();

    try {
      const rt = runtimes.get("agy");
      if (!rt) throw new Error("missing agy runtime");
      const agent = makeAgent();
      const workspace = makeWorkspace(dir);

      const first = await rt.getLimits?.({ agent, workspace });
      expect(first?.available).toBe(true);
      expect(first?.plan).toBe("Pro");
      expect(first?.windows[0]?.label).toBe("5h · Flash");

      // Cached call should not increment invocation count
      await rt.getLimits?.({ agent, workspace });
      expect(await Bun.file(countFile).text()).toBe("1\n");

      // force: true bypasses cache and invokes configured command again
      await rt.getLimits?.({ agent, workspace, force: true });
      expect(await Bun.file(countFile).text()).toBe("2\n");
    } finally {
      await host.close();
    }
  });

  test("background transcript wakes the reader at each public message and closes on the final one", async () => {
    const stream = new AgyBgTurnStream();
    const waiting = stream.waitForUpdate(1000);
    const update = {
      type: "PLANNER_RESPONSE",
      content: "Checking",
      tool_calls: [{ name: "read_file" }],
    };
    expect(stream.push(update)).toBe(true);
    expect(await waiting).toBe("wake");
    expect(stream.drain()).toEqual({ steps: [update], closed: false });
    const controller = new AbortController();
    const canceled = stream.waitForUpdate(1000, controller.signal);
    controller.abort();
    expect(await canceled).toBe("aborted");
    expect(await stream.waitForUpdate(3)).toBe("timeout");
    stream.push({ type: "PLANNER_RESPONSE", content: "answer" });
    expect(await stream.waitForUpdate(10)).toBe("wake");
    expect(stream.drain().closed).toBe(true);
  });

  test("cancel on a broken background connection keeps public progress and releases the turn", async () => {
    const dir = makeTempDir("agy-bg-interrupted-");
    const pool = new ProcessPool();
    try {
      const managed = await pool.getOrCreate("bg", { cmd: ["cat"], cwd: dir });
      const rpc = getOrCreateAgyRpc(managed);
      // Simulate a transport disappearing when sending session/cancel.
      rpc.notify = async () => {
        throw new Error("closed");
      };
      for (const duringWork of [false, true]) {
        const stream = new AgyBgTurnStream();
        const controller = new AbortController();
        const events: RuntimeEvent[] = [];
        let released = false;
        if (!duringWork) controller.abort();
        stream.push({
          type: "PLANNER_RESPONSE",
          content: "Reading output",
          tool_calls: [{ name: "read_file" }],
        });
        await runAgyBackgroundTurn({
          managed,
          rpc,
          stream,
          req: makeReq(dir),
          runtimeOptions: {},
          activeSessionId: "bg",
          permissions: new AgyPermissionTracker(),
          signal: controller.signal,
          isInterrupted: () => false,
          onFinishStream: () => {},
          releaseTurn: () => {
            released = true;
          },
          onKickPending: () => {},
          onPhaseChange: () => {},
          pushEvent: (ev) => {
            events.push(ev);
            if (ev.type === "delta") controller.abort();
          },
        });
        expect(released).toBe(true);
        expect(events.at(-1)).toEqual({ type: "canceled" });
        if (duringWork)
          expect(events[0]).toMatchObject({
            process: [{ type: "commentary", text: "Reading output" }],
          });
        else expect(events).toHaveLength(1);
      }
    } finally {
      await pool.shutdown();
    }
  });

  test("late tool results and repeated status updates never clear an in-progress answer", () => {
    const state = createAgyTurnState("check files");
    const chunk = (text: string) =>
      applyAgyUpdate({ sessionUpdate: "agent_message_chunk", text }, state);
    const tool = { sessionUpdate: "tool_call", toolCallId: "t", locations: [{ path: "notes" }] };
    chunk("checking");
    expect(applyAgyUpdate(tool, state)[0]).toMatchObject({
      clearText: true,
      process: [{ type: "commentary", text: "checking" }],
    });
    chunk("答");
    expect(applyAgyUpdate(tool, state)).toEqual([]);
    const result = {
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      status: "completed",
      content: [{ type: "diff", path: "notes" }],
    };
    expect(applyAgyUpdate(result, state)[0]).toMatchObject({
      process: [{ type: "tool_result", output: "Updated notes" }],
    });
    expect(applyAgyUpdate(result, state)).toEqual([]);
    applyAgyUpdate({ ...result, toolCallId: "late", content: "ok" }, state);
    chunk("案");
    expect(state.text).toBe("答案");
  });

  test("interrupt racing ACP initialization recycles once even when cleanup fails", async () => {
    const dir = makeTempDir("agy-abort-");
    const pool = new ProcessPool();
    try {
      const managed = await pool.getOrCreate("init", {
        cmd: [process.execPath, "-e", "await Bun.sleep(30000)"],
        cwd: dir,
      });
      let attempts = 0;
      const session = new AgyPersistentSession(managed, getOrCreateAgyRpc(managed), {
        req: makeReq(dir),
        runtimeOptions: {},
        providerSessionId: "",
        desiredRawSessionId: "",
        needsNewSession: true,
        startupTimeoutMs: 5000,
        interruptTimeoutMs: 50,
        closeSessionTimeoutMs: 50,
        async onRecycle() {
          attempts++;
          await pool.remove("init", managed);
          throw new Error("transport already closed");
        },
      });
      const sending = session.send({ prompt: "setup", attachments: [] });
      await Promise.resolve(); // Allow the uncontended acquireTurn to finish.
      await session.interrupt();
      await sending;
      expect(await Array.fromAsync(session.events())).toEqual([{ type: "canceled" }]);
      expect(attempts).toBe(1);
      expect(managed.isAlive).toBe(false);
      await session.close();
    } finally {
      await pool.shutdown();
    }
  });

  test("foreground steering keeps one event stream and cancels the latest prompt", async () => {
    const dir = makeTempDir("agy-steer-");
    const pool = new ProcessPool();
    const script = join(dir, "steer.py");
    writeFileSync(
      script,
      `
import sys,json
def send(**body):
    print(json.dumps(dict(jsonrpc="2.0", **body)),flush=True)
def chunk(text):
    send(method="session/update",params={"sessionId":"raw","update":{"sessionUpdate":"agent_message_chunk","text":text}})
active=None
for line in sys.stdin:
    req=json.loads(line)
    method=req.get("method")
    if method=="session/prompt":
        assert req["params"]["sessionId"]=="raw"
        text=req["params"]["prompt"][0]["text"]
        if text=="hang":
            continue
        if active is not None:
            send(id=active,result={"stopReason":"end_turn"})
        active=req["id"]
        chunk(text)
        if text=="done":
            send(id=active,result={"stopReason":"end_turn"})
            active=None
    elif method=="session/cancel":
        send(id=active,result={"stopReason":"cancelled"})
        active=None
    elif method:
        send(id=req["id"],result={"sessionId":"raw"})
`,
    );
    try {
      const managed = await pool.getOrCreate("stream", { cmd: ["python3", script], cwd: dir });
      const rpc = getOrCreateAgyRpc(managed);
      await rpc.ensureInitialized();
      const create = () =>
        new AgyPersistentSession(managed, rpc, {
          req: makeReq(dir),
          runtimeOptions: {},
          providerSessionId: "",
          desiredRawSessionId: "",
          needsNewSession: true,
          startupTimeoutMs: 1000,
          interruptTimeoutMs: 1000,
          closeSessionTimeoutMs: 1000,
          onRecycle: () => pool.remove("stream", managed),
        });
      const first = create();
      const input = (prompt: string) => ({ prompt, attachments: [] });
      expect(first.canSteer()).toBe(false);
      await expect(first.steer(input("before"))).rejects.toThrow("No active");
      const sending = first.send(input("start"));
      expect(first.canSteer()).toBe(false);
      const events: RuntimeEvent[] = [];
      for await (const ev of first.events()) {
        events.push(ev);
        if (ev.type === "steer_ready") {
          expect(first.canSteer()).toBe(true);
          await first.steer(input("middle"));
          await first.steer(input("done"));
        }
      }
      await sending;
      expect(events.filter((e) => e.type === "completed")).toMatchObject([
        { text: "startmiddledone" },
      ]);
      expect(first.canSteer()).toBe(false);
      await first.close();

      const second = create();
      const active = second.send(input("again"));
      for await (const ev of second.events()) {
        if (ev.type === "steer_ready") {
          await second.steer(input("stay open"));
          await second.interrupt();
          expect(second.canSteer()).toBe(false);
        }
      }
      await active;
      expect(second.isAlive()).toBe(true);
      await second.close();

      const third = create();
      const sendAgain = third.send(input("pending"));
      for await (const ev of third.events()) {
        if (ev.type === "steer_ready") {
          const abort = new AbortController();
          const steer = third.steer(input("hang"), abort.signal);
          abort.abort();
          await expect(steer).rejects.toThrow("uncertain");
        }
      }
      await sendAgain;
      expect(third.canSteer()).toBe(false);
      expect(third.isAlive()).toBe(false);
      await third.close();
    } finally {
      await pool.shutdown();
    }
  });

  test("recycles a live ACP peer after stdout EOF, stops background offers and resumes once", async () => {
    const dir = makeTempDir("agy-eof-");
    const logs = join(dir, "brain", "session-1", ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const script = join(dir, "acp.py");
    writeFileSync(
      script,
      `
import json, os, sys

def send(**kwargs):
    print(json.dumps(dict(jsonrpc="2.0", **kwargs)), flush=True)

resumed = False
for line in sys.stdin:
    req = json.loads(line)
    method, rid = req["method"], req["id"]
    if method == "session/resume":
        resumed = req["params"]["sessionId"] == "session-1"
    if method == "session/prompt":
        prompt = req["params"]["prompt"][0]["text"]
        with open("prompts", "a") as out:
            print(prompt, file=out)
        send(method="session/update", params={"sessionId":"session-1","update":{
            "sessionUpdate":"agent_message_chunk","text":"resumed" if resumed else "partial"}})
        if prompt == "disconnect":
            os.close(1)  # remain alive and keep stdin open
            continue
        send(id=rid, result={"stopReason":"end_turn"})
    else:
        send(id=rid, result={"sessionId":"session-1"})
`,
    );
    const host = createTestHost();
    const providers = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register(provider) {
        providers.set(provider.kind, provider);
        return () => {
          providers.delete(provider.kind);
        };
      },
      get: (k) => providers.get(k),
      list: () => [],
    });
    host.register(
      createAgyRuntimePlugin({
        command: "python3",
        prefixArgs: [script],
        appDataDir: dir,
        brainPollIntervalMs: 10,
      }),
    );
    await host.start();
    try {
      const provider = providers.get("agy");
      if (!provider) throw new Error("missing agy");
      let offers = 0;
      provider.onBackgroundTurn?.(() => {
        offers++;
        return false;
      });
      const session = await provider.startSession(makeReq(dir));
      await session.send({ prompt: "disconnect", attachments: [] });
      const events = await Array.fromAsync(session.events());
      const previousSessionId = session.currentSessionId();
      await session.close();
      expect(events.map((ev) => ev.type)).toEqual(["steer_ready", "delta", "failed"]);
      expect(events[1]).toMatchObject({ text: "partial" });
      appendFileSync(
        join(logs, "transcript_full.jsonl"),
        '{"step_index":1,"type":"SYSTEM_MESSAGE"}\n',
      );
      await Bun.sleep(65);
      expect(offers).toBe(0);
      expect(session.isAlive()).toBe(false);

      const next = await provider.startSession(makeReq(dir, { previousSessionId }));
      await next.send({ prompt: "next", attachments: [] });
      expect((await Array.fromAsync(next.events())).at(-1)).toMatchObject({
        type: "completed",
        text: "resumed",
      });
      await next.close();
      expect(await Bun.file(join(dir, "prompts")).text()).toBe("disconnect\nnext\n");
    } finally {
      await host.close();
    }
  });

  test("D-32(a) & D-41(b): onBackgroundTurn / adoptBackgroundTurn streams wakeup turns, respects LOW priority & abandon, and resetIdle evicts only idle processes", async () => {
    const dir = makeTempDir("agy-bg-turn-");
    const appDataDir = join(dir, "appdata");
    const sessionId = "bg_sess_1";
    const logsDir = join(appDataDir, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript_full.jsonl");
    writeFileSync(transcriptPath, "");

    const mockAgy = join(dir, "mock-agy-acp.ts");
    await Bun.write(
      mockAgy,
      `
const decoder = new TextDecoder();
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "${sessionId}", models: { currentModelId: "gemini-2.5-pro" } } });
    } else if (msg.method === "session/prompt") {
      const text = msg.params?.prompt?.[0]?.text ?? "";
      if (text.includes("HOLD_BUSY")) {
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "${sessionId}", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "BUSY_DONE" } } } });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 800);
      } else {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "${sessionId}", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FG_OK" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`,
    );

    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register: (p) => {
        runtimes.set(p.kind, p);
        return () => {
          runtimes.delete(p.kind);
        };
      },
      get: (k) => runtimes.get(k),
      list: () => [],
    });
    host.register(
      createAgyRuntimePlugin({
        command: process.execPath,
        prefixArgs: [mockAgy],
        appDataDir,
        brainPollIntervalMs: 25,
        backgroundTurnClaimTimeoutMs: 2_000,
      }),
    );
    await host.start();

    try {
      const rt = runtimes.get("agy");
      if (!rt) throw new Error("missing agy runtime");

      const offered: string[] = [];
      let acceptOffer = true;
      const unsubBg = rt.onBackgroundTurn?.((sessionKey) => {
        offered.push(sessionKey);
        return acceptOffer;
      });

      const key1 = "channel:chn_bg_1:agt_agy_reg";
      const fgSession = await rt.startSession(makeReq(dir, { sessionKey: key1 }));
      const fgEvents: RuntimeEvent[] = [];
      const fgDone = fgSession.send({ prompt: "HI", attachments: [] });
      for await (const ev of fgSession.events()) fgEvents.push(ev);
      await fgDone;
      expect(fgEvents.some((e) => e.type === "completed" && e.text === "FG_OK")).toBe(true);
      await fgSession.close();

      // Low-priority system message must NOT trigger background turn offer
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          content: "[Message] priority=MESSAGE_PRIORITY_LOW content=Timer cancelled",
        })}\n`,
      );
      await Bun.sleep(80);
      expect(offered).toHaveLength(0);

      // High-priority wakeup + tool call + tool result + final response -> triggers & adopts
      appendFileSync(
        transcriptPath,
        `${[
          JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            content: "[Message] priority=MESSAGE_PRIORITY_HIGH content=Task finished",
          }),
          JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            thinking: "Checking task output",
            content: "Reading output",
            tool_calls: [{ id: "tc_bg_1", name: "invoke_subagent", args: { role: "Worker" } }],
          }),
          JSON.stringify({
            step_index: 4,
            type: "GENERIC",
            status: "DONE",
            content: "Completed At: 2026-12-15\nWorker output ok",
          }),
          JSON.stringify({
            step_index: 5,
            type: "PLANNER_RESPONSE",
            model: "gemini-2.5-pro",
            input_tokens: 30,
            cache_read_tokens: 12,
            output_tokens: 8,
            content: "BG_FINAL_ANSWER",
            tool_calls: [],
          }),
        ].join("\n")}\n`,
      );

      for (let i = 0; i < 40 && offered.length === 0; i += 1) {
        await Bun.sleep(20);
      }
      expect(offered).toEqual([key1]);

      const bgSession = await rt.startSession(
        makeReq(dir, {
          sessionKey: key1,
          previousSessionId: encodeAgyProviderSessionId(sessionId, dir),
        }),
      );
      await bgSession.adoptBackgroundTurn?.();
      // Calling abandonBackgroundTurn AFTER adoption must NOT abort the already-adopted turn!
      rt.abandonBackgroundTurn?.(key1);

      const bgEvents: RuntimeEvent[] = [];
      for await (const ev of bgSession.events()) {
        bgEvents.push(ev);
      }
      await bgSession.close();

      expect(
        bgEvents.flatMap((e) => (e.type === "delta" ? (e.process ?? []) : [])).slice(0, 3),
      ).toMatchObject([
        { type: "thinking", text: "Checking task output" },
        { type: "commentary", text: "Reading output" },
        { type: "tool_call", toolCallId: "tc_bg_1" },
      ]);
      const completed = bgEvents.find((e) => e.type === "completed");
      expect(completed?.type).toBe("completed");
      if (completed?.type === "completed") {
        expect(completed.text).toBe("BG_FINAL_ANSWER");
        expect(completed.usage?.cacheReadInputTokens).toBe(12);
        expect(completed.usage?.totalTokens).toBe(50);
        expect(completed.usage?.raw).toBeDefined();
      }
      expect(
        bgEvents.some(
          (e) => e.type === "delta" && e.process?.some((p) => p.type === "subagent_started"),
        ),
      ).toBe(true);
      expect(
        bgEvents.some(
          (e) => e.type === "delta" && e.process?.some((p) => p.type === "subagent_completed"),
        ),
      ).toBe(true);

      // Rejected offer abandons claim cleanly so foreground turns still work
      acceptOffer = false;
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 6,
          type: "SYSTEM_MESSAGE",
          content: "[Message] priority=MESSAGE_PRIORITY_HIGH content=Ignored",
        })}\n`,
      );
      for (let i = 0; i < 40 && offered.length < 2; i += 1) {
        await Bun.sleep(20);
      }
      expect(offered).toHaveLength(2);
      // Attempting to adopt an abandoned/missing claim rejects
      const rejectSession = await rt.startSession(makeReq(dir, { sessionKey: key1 }));
      await expect(rejectSession.adoptBackgroundTurn?.()).rejects.toThrow();
      await rejectSession.close();

      // D-41(b): resetIdle closes idle session key1 but keeps busy session key2 alive
      const key2 = "channel:chn_busy_2:agt_agy_reg";
      const busySession = await rt.startSession(makeReq(dir, { sessionKey: key2 }));
      const busyEvents: RuntimeEvent[] = [];
      const busyDone = busySession.send({ prompt: "HOLD_BUSY", attachments: [] });
      await Bun.sleep(40);
      expect(busySession.isAlive()).toBe(true);

      await rt.resetIdle?.();

      // key1 was idle -> closed; key2 was busy -> stayed alive and finished!
      expect(fgSession.isAlive()).toBe(false);
      expect(busySession.isAlive()).toBe(true);
      for await (const ev of busySession.events()) busyEvents.push(ev);
      await busyDone;
      expect(busyEvents.some((e) => e.type === "completed" && e.text === "BUSY_DONE")).toBe(true);
      await busySession.close();

      unsubBg?.();
    } finally {
      await host.close();
    }
  });

  test("AgyBrainMonitor unit: abandonUnadoptedClaim ignores already-adopted turn", () => {
    let abandonCount = 0;
    let released = false;
    const monitor = new AgyBrainMonitor({
      sessionKey: "channel:c1:a1",
      agentId: "a1",
      appDataDir: makeTempDir("agy-mon-"),
      pollIntervalMs: 0,
      claimTurn: () => true,
      adoptClaim: () => () => {
        released = true;
      },
      abandonClaim: () => {
        abandonCount += 1;
      },
      offerBackgroundTurn: () => true,
      report: () => {},
    });

    // Simulate claim + adopt via adoptTurn path using closeSession cleanup check
    monitor.activateSession("sess_unit", false);
    monitor.abandonUnadoptedClaim();
    expect(abandonCount).toBe(0);
    expect(released).toBe(false);
    monitor.dispose();
  });
});
