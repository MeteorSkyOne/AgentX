import { describe, expect, test } from "bun:test";
import {
  AgentProviderLimitsSchema,
  AgentSchema,
  ChannelSettingsSchema,
  ConversationSkillSchema,
  IdPrefix,
  MessageReplyPreviewSchema,
  MessageSchema,
  newId,
  PluginManifestSchema,
  RuntimeEventSchema,
} from "../src/index.ts";

describe("@agentx/protocol", () => {
  test("generates prefixed sortable IDs", () => {
    const a = newId(IdPrefix.message);
    const b = newId(IdPrefix.message);
    expect(a.startsWith("msg_")).toBe(true);
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(20);
  });

  test("validates PluginManifest with defaults", () => {
    const parsed = PluginManifestSchema.parse({
      id: "@agentx/plugin-roadmap",
      name: "Roadmap",
      version: "1.0.0",
      permissions: ["http:routes", "db:tables"],
    });
    expect(parsed.mode).toBe("in-process");
    expect(parsed.inject.required).toEqual([]);
    expect(parsed.permissions).toEqual(["http:routes", "db:tables"]);
  });

  test("rejects invalid plugin IDs", () => {
    expect(() =>
      PluginManifestSchema.parse({
        id: "Invalid Plugin ID!",
        name: "Bad",
        version: "1.0.0",
      }),
    ).toThrow();
  });

  test("validates Agent and Message without legacy bot_users indirection", () => {
    const now = Date.now();
    const agent = AgentSchema.parse({
      id: newId(IdPrefix.agent),
      orgId: newId(IdPrefix.org),
      kind: "claude",
      name: "Neon",
      handle: "neon",
      configWorkspaceId: newId(IdPrefix.workspace),
      createdAt: now,
      updatedAt: now,
    });
    expect(agent.flags.enabled).toBe(true);
    expect(agent.mcpConfig.disabledTools).toEqual([]);

    const message = MessageSchema.parse({
      id: newId(IdPrefix.message),
      orgId: agent.orgId,
      conversationType: "thread",
      conversationId: newId(IdPrefix.thread),
      senderType: "agent",
      senderId: agent.id,
      body: "Hello from v2",
      createdAt: now,
      updatedAt: now,
    });
    expect(message.kind).toBe("text");
    expect(message.senderId).toBe(agent.id);
  });

  test("validates discriminated RuntimeEvent union", () => {
    const ev = RuntimeEventSchema.parse({
      type: "delta",
      text: "chunk",
      plan: {
        steps: [{ step: "Build M0", status: "in_progress" }],
      },
    });
    expect(ev.type).toBe("delta");
  });

  test("validates ConversationSkill and AgentProviderLimits optional parity fields", () => {
    const skill = ConversationSkillSchema.parse({
      name: "code-review",
      displayName: "Code Review",
      description: "Review diffs carefully",
      prompt: "Inspect every changed line.",
      filePath: "/ws/.claude/skills/code-review/SKILL.md",
      source: "workspace",
      conflictsWithBuiltin: false,
    });
    expect(skill.displayName).toBe("Code Review");
    expect(skill.prompt).toBe("Inspect every changed line.");
    expect(skill.filePath).toBe("/ws/.claude/skills/code-review/SKILL.md");
    expect(skill.conflictsWithBuiltin).toBe(false);

    const limits = AgentProviderLimitsSchema.parse({
      agentId: "agt_1",
      kind: "claude",
      available: true,
      plan: "max",
      auth: {
        loggedIn: true,
        method: "oauth",
        provider: "anthropic",
        plan: "max",
      },
      windows: [{ label: "5h", usedPercent: 25 }],
      fetchedAt: Date.now(),
    });
    expect(limits.auth?.loggedIn).toBe(true);
    expect(limits.auth?.method).toBe("oauth");
  });

  test("ChannelSettingsSchema defaults to 6 batches and 12 runs while preserving overrides", () => {
    expect(ChannelSettingsSchema.parse({})).toEqual({
      teamMaxBatches: 6,
      teamMaxRuns: 12,
    });
    expect(ChannelSettingsSchema.parse({ teamMaxBatches: 3, teamMaxRuns: 8 })).toEqual({
      teamMaxBatches: 3,
      teamMaxRuns: 8,
    });
  });

  test("MessageSchema supports optional replyTo preview and deleted target previews", () => {
    const now = Date.now();
    const base = {
      id: newId(IdPrefix.message),
      orgId: newId(IdPrefix.org),
      conversationType: "channel" as const,
      conversationId: newId(IdPrefix.channel),
      senderType: "user" as const,
      senderId: newId(IdPrefix.user),
      body: "Following up",
      createdAt: now,
      updatedAt: now,
    };

    const withoutReplyTo = MessageSchema.parse(base);
    expect(withoutReplyTo.replyTo).toBeUndefined();

    const withNull = MessageSchema.parse({ ...base, replyTo: null });
    expect(withNull.replyTo).toBeNull();

    const preview = MessageReplyPreviewSchema.parse({
      id: newId(IdPrefix.message),
      senderType: "agent",
      senderId: newId(IdPrefix.agent),
      senderName: "Neon",
      body: "Original answer",
    });
    const withPreview = MessageSchema.parse({
      ...base,
      replyToId: preview.id,
      replyTo: preview,
    });
    expect(withPreview.replyTo).toEqual(preview);

    const deletedPreview = MessageReplyPreviewSchema.parse({
      id: newId(IdPrefix.message),
      senderType: "system",
      senderId: "",
      body: "",
      deleted: true,
    });
    expect(deletedPreview.deleted).toBe(true);
  });
});
