import { describe, expect, test } from "bun:test";
import {
  AgentEnvPatchSchema,
  AgentProviderLimitsSchema,
  type AgentRuntimeProvider,
  BackgroundTaskNotFoundError,
  BackgroundTaskOutputAccessError,
  BackgroundTaskStopRejectedError,
  BackgroundTaskTimeoutError,
  ConversationContextSchema,
  ConversationSkillSchema,
  KernelEventMapSchema,
  MessageMetricsSchema,
  PermissionSchema,
  PluginManifestSchema,
  ProjectSearchHitSchema,
  RuntimeSteerUncertainError,
  UiSlotContributionMetaSchema,
  UiSlotGroupSchema,
  UiSlotIdSchema,
  UserPreferencesSchema,
} from "../src/index.ts";

describe("@agentx/protocol M-FE1 contracts", () => {
  test("run events preserve server timing and accept older payloads without timing", () => {
    const base = { runId: "run_1", agentId: "agt_1", error: "disconnected" };
    const timing = { startedAt: 1200, elapsedMs: 4550 };
    for (const type of ["run.started", "run.delta", "run.failed"] as const) {
      const schema = KernelEventMapSchema[type];
      expect(schema.parse({ ...base, ...timing })).toMatchObject(timing);
      expect(schema.parse(base).elapsedMs).toBeUndefined();
      expect(schema.safeParse({ ...base, elapsedMs: -1 }).success).toBe(false);
    }
  });

  test("validates expanded UiSlotIdSchema (11 slots) and UiSlotContributionMetaSchema", () => {
    expect(UiSlotIdSchema.options).toHaveLength(11);
    expect(UiSlotIdSchema.options).toContain("shell.bottomDocks");
    expect(UiSlotIdSchema.options).toContain("shell.overlays");
    expect(UiSlotIdSchema.options).toContain("shell.commandPalette");

    expect(UiSlotGroupSchema.options).toEqual(["primary", "tools", "admin", "footer"]);

    const meta = UiSlotContributionMetaSchema.parse({
      slot: "shell.bottomDocks",
      id: "terminal-dock",
      label: "Terminal",
      icon: "terminal",
      group: "tools",
      order: 10,
      shortcut: "Ctrl+`",
      badgeKey: "terminal.count",
    });
    expect(meta.slot).toBe("shell.bottomDocks");
    expect(meta.group).toBe("tools");
  });

  test("validates new system-ops permissions in PluginManifestSchema", () => {
    for (const perm of ["system:admin", "process:exec", "network:outbound"] as const) {
      expect(PermissionSchema.parse(perm)).toBe(perm);
    }

    const manifest = PluginManifestSchema.parse({
      id: "@agentx/plugin-system-ops",
      name: "System Ops",
      version: "2.0.0",
      permissions: [
        "system:admin",
        "process:exec",
        "network:outbound",
        "storage:kv",
        "storage:secrets",
      ],
      contributes: {
        uiSlots: ["settings.sections"],
      },
    });
    expect(manifest.permissions).toContain("system:admin");
  });

  test("validates UserPreferencesSchema defaults and overrides", () => {
    const defaults = UserPreferencesSchema.parse({});
    expect(defaults).toEqual({
      showTtft: true,
      showTps: true,
      hideAvatars: false,
      theme: "dark",
      density: "comfortable",
    });

    const custom = UserPreferencesSchema.parse({
      showTtft: false,
      theme: "light",
      density: "compact",
    });
    expect(custom.showTtft).toBe(false);
    expect(custom.theme).toBe("light");
    expect(custom.density).toBe("compact");
  });

  test("validates AgentEnvPatchSchema and MessageMetricsSchema", () => {
    const patch = AgentEnvPatchSchema.parse({
      set: { API_KEY: "secret" },
      unset: ["OLD_KEY"],
    });
    expect(patch.set.API_KEY).toBe("secret");
    expect(patch.unset).toEqual(["OLD_KEY"]);

    const metrics = MessageMetricsSchema.parse({
      ttftMs: 120,
      tps: 42.5,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.01,
      durationMs: 1200,
    });
    expect(metrics.ttftMs).toBe(120);
    expect(metrics.tps).toBe(42.5);
  });

  test("validates AgentProviderLimitsSchema, ConversationSkillSchema, ConversationContextSchema, ProjectSearchHitSchema", () => {
    const limits = AgentProviderLimitsSchema.parse({
      agentId: "agt_1",
      kind: "claude",
      available: true,
      plan: "pro",
      windows: [{ label: "5h", usedPercent: 25, remainingPercent: 75, resetAt: 1700000000 }],
      fetchedAt: 1700000000,
    });
    expect(limits.windows[0]?.label).toBe("5h");

    const skill = ConversationSkillSchema.parse({
      name: "commit",
      source: "workspace",
      agentId: "agt_1",
      agentHandle: "claude",
      agentName: "Claude",
    });
    expect(skill.description).toBe("");

    const ctx = ConversationContextSchema.parse({
      conversationType: "channel",
      conversationId: "chn_1",
      sessions: [
        {
          agentId: "agt_1",
          agentName: "Claude",
          kind: "claude",
          sessionId: "sess_1",
          model: "claude-sonnet-4-5",
          contextTokens: 1200,
          contextWindow: 200000,
          totalCostUsd: 0.05,
          updatedAt: 1700000000,
        },
      ],
    });
    expect(ctx.sessions).toHaveLength(1);

    const hit = ProjectSearchHitSchema.parse({
      kind: "message",
      threadId: "thr_1",
      channelId: "chn_1",
      channelName: "general",
      threadTitle: "Bug report",
      messageId: "msg_1",
      snippet: "...found match...",
      createdAt: 1700000000,
    });
    expect(hit.kind).toBe("message");
  });

  test("preserves run.input_resolved questionId and runtime inspection hook types", () => {
    const resolved = KernelEventMapSchema["run.input_resolved"].parse({
      runId: "run_1",
      agentId: "agt_1",
      questionId: "q_1",
    });
    expect(resolved.questionId).toBe("q_1");

    const providerShape: Pick<
      AgentRuntimeProvider,
      "getLimits" | "listSkills" | "listCommands" | "resetIdle"
    > = {
      getLimits: async ({ agent, force }) => ({
        agentId: agent.id,
        kind: agent.kind,
        available: Boolean(force ?? true),
        windows: [],
        fetchedAt: Date.now(),
      }),
      listSkills: async () => [],
      listCommands: async () => [
        { name: "askdemo", description: "Ask demo command", source: "extension" },
      ],
      resetIdle: async () => {},
    };
    expect(typeof providerShape.getLimits).toBe("function");
    expect(typeof providerShape.listSkills).toBe("function");
    expect(typeof providerShape.listCommands).toBe("function");
    expect(typeof providerShape.resetIdle).toBe("function");
  });

  test("instantiates runtime and background task error classes cleanly", () => {
    const steerErr = new RuntimeSteerUncertainError("uncertain");
    expect(steerErr.deliveryUnknown).toBe(true);
    expect(steerErr.name).toBe("RuntimeSteerUncertainError");

    expect(new BackgroundTaskNotFoundError().name).toBe("BackgroundTaskNotFoundError");
    expect(new BackgroundTaskOutputAccessError().name).toBe("BackgroundTaskOutputAccessError");
    expect(new BackgroundTaskTimeoutError().name).toBe("BackgroundTaskTimeoutError");
    expect(new BackgroundTaskStopRejectedError().name).toBe("BackgroundTaskStopRejectedError");
  });
});
