import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { createCodexRuntimePlugin } from "../src/index.ts";
import { inspectCodexLimits, inspectCodexSkills } from "../src/inspect.ts";
import { applyCodexNotification, createTurnNotificationState } from "../src/notifications.ts";
import { buildCodexUserInput } from "../src/protocol.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeReq(overrides: Partial<StartSessionRequest> = {}): StartSessionRequest {
  return {
    agentId: "agt_codex_parity",
    workspacePath: tmpdir(),
    model: "gpt-5.4",
    effort: "medium",
    systemPrompt: "Be concise.",
    systemPromptMode: "append",
    permissionMode: "acceptEdits",
    fastMode: false,
    yoloMode: false,
    env: {},
    sessionKey: `channel:chn_codex_parity:${Math.random().toString(36).slice(2, 8)}`,
    runtimeConfig: {},
    ...overrides,
  };
}

function makeInspectContext(
  workspacePath: string,
  env: Record<string, string> = {},
): { agent: Agent; workspace: Workspace } {
  const now = Date.now();
  return {
    agent: {
      id: "agt_codex_parity",
      orgId: "org_1",
      kind: "codex",
      name: "Codex",
      handle: "codex",
      description: "",
      systemPrompt: "",
      systemPromptMode: "append",
      model: "",
      effort: "",
      configWorkspaceId: "wks_1",
      defaultWorkspaceId: "wks_1",
      flags: { enabled: true, fastMode: false, yoloMode: false },
      env,
      mcpConfig: { disabledTools: [], disabledPlugins: [] },
      runtimeConfig: {},
      createdAt: now,
      updatedAt: now,
    },
    workspace: {
      id: "wks_1",
      orgId: "org_1",
      type: "local",
      name: "WS",
      path: workspacePath,
      config: {},
      createdBy: "usr_1",
      createdAt: now,
      updatedAt: now,
    },
  };
}

function createRuntimesHost() {
  const host = createTestHost();
  const runtimes = new Map<string, AgentRuntimeProvider>();
  host.engine.provideHostService("runtimes", {
    register(provider) {
      runtimes.set(provider.kind, provider);
      return () => {
        runtimes.delete(provider.kind);
      };
    },
    get: (kind) => runtimes.get(kind),
    list: () =>
      Array.from(runtimes.values()).map((r) => ({ kind: r.kind, displayName: r.displayName })),
  });
  return { host, runtimes };
}

describe("plugins/runtime-codex parity regressions (M3a)", () => {
  test("D-26: buildCodexUserInput renders context, attachment references, and localImage items", () => {
    const items = buildCodexUserInput({
      prompt: "",
      context: "Earlier: Bob shared a diagram.",
      attachments: [
        {
          id: "att_img",
          filename: "diagram.png",
          contentType: "image/png",
          kind: "image",
          sizeBytes: 2048,
          localPath: "/tmp/diagram.png",
        },
        {
          id: "att_doc",
          filename: "spec.md",
          contentType: "text/markdown",
          kind: "text",
          sizeBytes: 120,
          localPath: "/tmp/spec.md",
        },
      ],
    });

    expect(items).toHaveLength(2);
    expect(items[0]?.type).toBe("text");
    expect(items[0]?.text).toContain("Earlier: Bob shared a diagram.");
    expect(items[0]?.text).toContain("Please review the attached file(s).");
    expect(items[0]?.text).toContain("Attachments available to this agent:");
    expect(items[0]?.text).toContain(
      "- diagram.png (image, image/png, 2048 bytes): /tmp/diagram.png",
    );
    expect(items[0]?.text).toContain("- spec.md (text, text/markdown, 120 bytes): /tmp/spec.md");
    expect(items[1]).toEqual({ type: "localImage", path: "/tmp/diagram.png" });
  });

  test("D-30(a) & D-31: emits subagent_started/subagent_completed for collabAgentToolCall and preserves delta.text streaming", () => {
    const state = createTurnNotificationState(null, "gpt-5.4");

    // D-31 preserved: item/agentMessage/delta streams immediately as delta.text
    const textDelta = applyCodexNotification(
      {
        method: "item/agentMessage/delta",
        params: { itemId: "msg_1", delta: "Launching helper..." },
      },
      state,
    );
    expect(textDelta.events).toEqual([{ type: "delta", text: "Launching helper..." }]);

    // spawnAgent started -> tool_call(Agent) + subagent_started
    const spawnStarted = applyCodexNotification(
      {
        method: "item/started",
        params: {
          item: {
            type: "collabAgentToolCall",
            id: "call_spawn_1",
            tool: "spawnAgent",
            prompt: "Audit module",
            receiverThreadIds: ["thr_sub_1"],
            agentsStates: { thr_sub_1: { status: "pendingInit" } },
          },
        },
      },
      state,
    );
    expect(spawnStarted.events).toEqual([
      {
        type: "delta",
        text: "",
        process: [
          {
            type: "tool_call",
            toolName: "Agent",
            toolCallId: "call_spawn_1",
            status: "started",
            input: { description: "Audit module" },
            raw: {
              type: "collabAgentToolCall",
              id: "call_spawn_1",
              tool: "spawnAgent",
              prompt: "Audit module",
              receiverThreadIds: ["thr_sub_1"],
              agentsStates: { thr_sub_1: { status: "pendingInit" } },
            },
          },
          { type: "subagent_started", toolCallId: "call_spawn_1" },
        ],
      },
    ]);

    // spawnAgent completed while subagent is still running -> tool_result only, NOT subagent_completed
    const spawnCompletedRunning = applyCodexNotification(
      {
        method: "item/completed",
        params: {
          item: {
            type: "collabAgentToolCall",
            id: "call_spawn_1",
            tool: "spawnAgent",
            status: "completed",
            receiverThreadIds: ["thr_sub_1"],
            agentsStates: { thr_sub_1: { status: "running" } },
          },
        },
      },
      state,
    );
    expect(spawnCompletedRunning.events).toEqual([
      {
        type: "delta",
        text: "",
        process: [
          {
            type: "tool_result",
            toolName: "Agent",
            toolCallId: "call_spawn_1",
            status: "completed",
            raw: {
              type: "collabAgentToolCall",
              id: "call_spawn_1",
              tool: "spawnAgent",
              status: "completed",
              receiverThreadIds: ["thr_sub_1"],
              agentsStates: { thr_sub_1: { status: "running" } },
            },
          },
        ],
      },
    ]);

    // wait completed with errored subagent -> subagent_completed(failed)
    const waitDone = applyCodexNotification(
      {
        method: "item/completed",
        params: {
          item: {
            type: "collabAgentToolCall",
            id: "call_wait_1",
            tool: "wait",
            agentsStates: { thr_sub_1: { status: "errored" } },
          },
        },
      },
      state,
    );
    expect(waitDone.events).toEqual([
      {
        type: "delta",
        text: "",
        process: [{ type: "subagent_completed", toolCallId: "call_spawn_1", status: "failed" }],
      },
    ]);

    // subAgentActivity fallback for a second subagent
    const actStarted = applyCodexNotification(
      {
        method: "item/started",
        params: {
          item: {
            type: "subAgentActivity",
            id: "call_act_2",
            agentThreadId: "thr_sub_2",
            kind: "started",
          },
        },
      },
      state,
    );
    expect(actStarted.events[0]).toEqual({
      type: "delta",
      text: "",
      process: [{ type: "subagent_started", toolCallId: "call_act_2" }],
    });

    const actInterrupted = applyCodexNotification(
      {
        method: "item/completed",
        params: {
          item: {
            type: "subAgentActivity",
            id: "call_act_2",
            agentThreadId: "thr_sub_2",
            kind: "interrupted",
          },
        },
      },
      state,
    );
    expect(actInterrupted.events[0]).toEqual({
      type: "delta",
      text: "",
      process: [{ type: "subagent_completed", toolCallId: "call_act_2", status: "stopped" }],
    });
  });

  test("D-30(b) & D-41(b): inspectCodexLimits handles rateLimitsByLimitId.codex, snake_case, requiresOpenaiAuth, rateLimitReachedType, force, command, and resetIdle", async () => {
    const dir = makeTempDir("codex-limits-reset-");
    const hitCounterFile = join(dir, "hits.txt");
    writeFileSync(hitCounterFile, "");

    const mockBin = join(dir, "custom-codex");
    writeFileSync(
      mockBin,
      `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const decoder = new TextDecoder();
let buf = "";
let holdTimer = null;
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    } else if (msg.method === "account/read") {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          requires_openai_auth: false,
          auth_mode: "chatgpt",
          plan_type: "team"
        }
      }));
    } else if (msg.method === "account/rateLimits/read") {
      appendFileSync(${JSON.stringify(hitCounterFile)}, "1\\n");
      const count = readFileSync(${JSON.stringify(hitCounterFile)}, "utf8").trim().split("\\n").length;
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          rate_limits_by_limit_id: {
            codex: {
              primary: { used_percent: count * 15, window_duration_mins: 300, resets_at: 1893456000 },
              secondary: { used_percent: 50, window_duration_mins: 10080 },
              rate_limit_reached_type: "five_hour_limit"
            }
          }
        }
      }));
    } else if (msg.method === "thread/start") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_live" }, model: "gpt-5.4" } }));
    } else if (msg.method === "turn/start") {
      const text = msg.params?.input?.[0]?.text ?? "";
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1" } } }));
      if (text.includes("HOLD")) {
        holdTimer = setTimeout(() => {
          console.log(JSON.stringify({
            method: "item/completed",
            params: { threadId: "thr_live", turnId: "turn_1", item: { id: "m1", type: "agentMessage", text: "DONE_HELD" } }
          }));
          console.log(JSON.stringify({
            method: "turn/completed",
            params: { threadId: "thr_live", turn: { id: "turn_1", status: "completed" } }
          }));
        }, 120);
      } else {
        console.log(JSON.stringify({
          method: "item/completed",
          params: { threadId: "thr_live", turnId: "turn_1", item: { id: "m1", type: "agentMessage", text: "DONE_FAST" } }
        }));
        console.log(JSON.stringify({
          method: "turn/completed",
          params: { threadId: "thr_live", turn: { id: "turn_1", status: "completed" } }
        }));
      }
    }
  }
}
if (holdTimer) clearTimeout(holdTimer);
`,
    );
    chmodSync(mockBin, 0o755);

    const { host, runtimes } = createRuntimesHost();
    host.register(createCodexRuntimePlugin({ command: mockBin }));

    try {
      await host.start();
      const rt = runtimes.get("codex");
      if (!rt) throw new Error("missing codex runtime");

      const ctx = makeInspectContext(dir);
      const lim1 = await rt.getLimits?.(ctx);
      expect(lim1?.available).toBe(true);
      expect(lim1?.plan).toBe("team");
      expect(lim1?.auth).toEqual({
        loggedIn: true,
        method: "chatgpt",
        provider: "openai",
        plan: "team",
      });
      expect(lim1?.windows.map((w) => w.label)).toEqual(["5h", "7d"]);
      expect(lim1?.windows[0]?.usedPercent).toBe(15);
      expect(lim1?.windows[0]?.resetAt).toBe(1893456000 * 1000);
      expect(lim1?.windows[1]?.usedPercent).toBe(50);
      expect(lim1?.error).toBe("Codex reports a rate limit is currently reached: five_hour_limit");

      // Cached without force
      const limCached = await rt.getLimits?.(ctx);
      expect(limCached?.windows[0]?.usedPercent).toBe(15);

      // force: true bypasses cache
      const limForced = await rt.getLimits?.({ ...ctx, force: true });
      expect(limForced?.windows[0]?.usedPercent).toBe(30);

      // requires_openai_auth: true without account object -> loggedIn: false
      const unauthBin = join(dir, "unauth-codex");
      writeFileSync(
        unauthBin,
        `#!/usr/bin/env bun
console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { requires_openai_auth: true } }));
console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { rate_limits: {} } }));
`,
      );
      chmodSync(unauthBin, 0o755);
      const unauthLimits = await inspectCodexLimits(unauthBin, ctx.agent);
      expect(unauthLimits.available).toBe(false);
      expect(unauthLimits.auth?.loggedIn).toBe(false);

      // resetIdle closes idle pooled process while preserving active busy process
      const idleSession = await rt.startSession(
        makeReq({ workspacePath: dir, sessionKey: "codex-reset:idle" }),
      );
      const idleSend = idleSession.send({ prompt: "fast", attachments: [] });
      for await (const _ev of idleSession.events()) {
        // drain
      }
      await idleSend;
      expect(idleSession.isAlive()).toBe(true);

      const busySession = await rt.startSession(
        makeReq({ workspacePath: dir, sessionKey: "codex-reset:busy" }),
      );
      const busySend = busySession.send({ prompt: "HOLD", attachments: [] });
      await Bun.sleep(25);
      await rt.resetIdle?.();

      expect(idleSession.isAlive()).toBe(false);
      expect(busySession.isAlive()).toBe(true);

      const busyEvents: RuntimeEvent[] = [];
      for await (const ev of busySession.events()) busyEvents.push(ev);
      await busySend;
      expect(busyEvents.some((e) => e.type === "completed")).toBe(true);
    } finally {
      await host.close();
    }
  });

  test("D-30(c): inspectCodexSkills reads config.toml [plugins] and [[skills.config]], plugins dir, and symlinks", async () => {
    const dir = makeTempDir("codex-skills-d30-");
    const homeDir = join(dir, "home");
    const codexHome = join(homeDir, ".codex");
    const wsDir = join(dir, "workspace");

    // Workspace skill via symlink + suppressed skill via [[skills.config]] enabled=false
    const externalSkillTarget = join(dir, "external-skill");
    mkdirSync(externalSkillTarget, { recursive: true });
    writeFileSync(
      join(externalSkillTarget, "SKILL.md"),
      "---\nname: linked-codex\ndescription: Via symlink\n---\nLinked body",
    );
    mkdirSync(join(wsDir, ".codex", "skills", "blocked"), { recursive: true });
    const blockedPath = join(wsDir, ".codex", "skills", "blocked", "SKILL.md");
    writeFileSync(blockedPath, "---\nname: blocked\n---\nDisabled body");
    symlinkSync(externalSkillTarget, join(wsDir, ".codex", "skills", "linked-codex"));
    symlinkSync(join(wsDir, ".codex", "skills"), join(externalSkillTarget, "cycle"));

    // Extra skill enabled via [[skills.config]]
    const extraSkillDir = join(dir, "extra-skills", "custom");
    mkdirSync(extraSkillDir, { recursive: true });
    const extraSkillFile = join(extraSkillDir, "SKILL.md");
    writeFileSync(extraSkillFile, "---\nname: extra-toml\n---\nFrom TOML");

    // Plugins under $CODEX_HOME/plugins/cache/<mkt>/<plugin>
    const enabledPluginSkills = join(
      codexHome,
      "plugins",
      "cache",
      "official",
      "helper",
      "skills",
      "plug-helper",
    );
    mkdirSync(enabledPluginSkills, { recursive: true });
    writeFileSync(
      join(enabledPluginSkills, "SKILL.md"),
      "---\nname: plug-helper\n---\nPlugin help",
    );

    const disabledPluginSkills = join(
      codexHome,
      "plugins",
      "cache",
      "official",
      "muted",
      "skills",
      "plug-muted",
    );
    mkdirSync(disabledPluginSkills, { recursive: true });
    writeFileSync(
      join(disabledPluginSkills, "SKILL.md"),
      "---\nname: plug-muted\n---\nShould not load",
    );

    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      join(codexHome, "config.toml"),
      `
[plugins."helper@official"]
enabled = true

[plugins."muted@official"]
enabled = false

[[skills.config]]
path = ${JSON.stringify(blockedPath)}
enabled = false

[[skills.config]]
path = ${JSON.stringify(extraSkillFile)}
enabled = true
`,
    );

    const ctx = makeInspectContext(wsDir, { HOME: homeDir, CODEX_HOME: codexHome });
    const skills = await inspectCodexSkills(ctx.agent, ctx.workspace);
    const names = skills.map((s) => s.name);

    expect(names).toContain("linked-codex");
    expect(names).toContain("extra-toml");
    expect(names).toContain("plug-helper");
    expect(names).not.toContain("blocked");
    expect(names).not.toContain("plug-muted");
    expect(skills.find((s) => s.name === "plug-helper")?.source).toBe("plugin");
  });
});
