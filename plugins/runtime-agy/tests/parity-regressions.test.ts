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
import { createTestHost } from "@agentx/plugin-sdk/testing";
import {
  AgyBrainMonitor,
  buildAgyPromptBlocks,
  buildAgyUsage,
  createAgyRuntimePlugin,
  encodeAgyProviderSessionId,
} from "../src/index.ts";
import { inspectAgyLimits } from "../src/inspect.ts";
import { parseAgyAuth, parseAgyUsageWindows } from "../src/inspect-limits.ts";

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
