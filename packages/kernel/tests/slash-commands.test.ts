import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import type {
  AgentProviderLimits,
  AgentRuntimeProvider,
  AgentSessionHandle,
  ContextUsage,
  ConversationSkill,
  Message,
  RuntimeEvent,
  RuntimeInput,
  StartSessionRequest,
} from "@agentx/protocol";
import { createKernel } from "../src/kernel.ts";
import type { CommandRegistry, RuntimeRegistry } from "../src/services/registries.ts";

interface CapturedTurn {
  kind: string;
  req: StartSessionRequest;
  input: RuntimeInput;
}

interface MockRuntimeConfig {
  kind: string;
  supportsInterrupt?: boolean;
  skills?: Array<
    ConversationSkill & {
      displayName?: string;
      prompt?: string;
      filePath?: string;
      conflictsWithBuiltin?: boolean;
    }
  >;
  limits?: AgentProviderLimits & {
    auth?: { loggedIn: boolean; method?: string; provider?: string; plan?: string };
  };
  liveContextUsage?: ContextUsage | null;
  liveContextThrows?: boolean;
  claudeContextText?: string;
  turnContextUsage?: ContextUsage;
  holdStart?: () => Promise<void>;
  holdTurn?: (
    input: RuntimeInput,
    controls: {
      interrupted: () => boolean;
      aborted: () => boolean;
      closed: () => boolean;
      signal?: AbortSignal;
      waitInterrupt: Promise<void>;
      waitClose: Promise<void>;
    },
  ) => Promise<void>;
}

function createMockRuntime(
  cfg: MockRuntimeConfig,
  captured: CapturedTurn[],
  interruptLog: string[],
): AgentRuntimeProvider {
  let turnCounter = 0;
  return {
    kind: cfg.kind,
    displayName: `Mock ${cfg.kind}`,
    async getLimits({ agent }) {
      if (cfg.limits) return { ...cfg.limits, agentId: agent.id };
      return {
        agentId: agent.id,
        kind: cfg.kind,
        available: false,
        windows: [],
        fetchedAt: Date.now(),
      };
    },
    async listSkills() {
      return cfg.skills ?? [];
    },
    async startSession(req, startSignal): Promise<AgentSessionHandle> {
      if (cfg.holdStart) {
        await cfg.holdStart();
      }
      if (startSignal?.aborted) {
        throw new Error("startSession aborted");
      }
      turnCounter += 1;
      const sessionId = `${cfg.kind}_sess_${turnCounter}`;
      let interrupted = false;
      let closed = false;
      let resolveInterrupt!: () => void;
      const waitInterrupt = new Promise<void>((r) => {
        resolveInterrupt = r;
      });
      let resolveClose!: () => void;
      const waitClose = new Promise<void>((r) => {
        resolveClose = r;
      });
      const events: RuntimeEvent[] = [];
      let done = false;
      let wake: (() => void) | null = null;
      const push = (ev: RuntimeEvent) => {
        events.push(ev);
        wake?.();
        wake = null;
      };
      const finish = () => {
        done = true;
        wake?.();
        wake = null;
      };

      const handle: AgentSessionHandle = {
        async send(input, signal) {
          captured.push({ kind: cfg.kind, req, input });
          if (input.prompt === "/context" && cfg.claudeContextText) {
            push({ type: "delta", text: cfg.claudeContextText });
            push({ type: "completed", text: cfg.claudeContextText });
            finish();
            return;
          }
          if (cfg.holdTurn) {
            await cfg.holdTurn(input, {
              interrupted: () => interrupted,
              aborted: () => Boolean(signal?.aborted),
              closed: () => closed,
              signal,
              waitInterrupt,
              waitClose,
            });
          }
          if (interrupted || signal?.aborted || closed) {
            push({ type: "canceled" });
          } else {
            const replyText = `ok:${cfg.kind}:${input.prompt}`;
            push({ type: "delta", text: replyText });
            push({
              type: "completed",
              text: replyText,
              ...(cfg.turnContextUsage
                ? { usage: { context: cfg.turnContextUsage, totalTokens: 100 } }
                : {}),
            });
          }
          finish();
        },
        async *events() {
          while (!done || events.length > 0) {
            const next = events.shift();
            if (next) {
              yield next;
              continue;
            }
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        },
        currentSessionId: () => sessionId,
        isAlive: () => !closed,
        async close() {
          closed = true;
          resolveClose();
          finish();
        },
        async respondToInputRequest() {},
        async getContextUsage() {
          if (cfg.liveContextThrows) {
            throw new Error("probe failure");
          }
          return cfg.liveContextUsage ?? null;
        },
      };

      if (cfg.supportsInterrupt) {
        handle.interrupt = async () => {
          interrupted = true;
          interruptLog.push(`${cfg.kind}:${req.agentId}`);
          resolveInterrupt();
        };
      }
      return handle;
    },
  };
}

async function setupKernelEnv(runtimesConfig: MockRuntimeConfig[], registerPluginCmd = true) {
  const tmpDir = mkdtempSync(join(tmpdir(), "agentx-slash-cmd-"));
  const workspaceDir = join(tmpDir, "repo");
  mkdirSync(workspaceDir, { recursive: true });
  const captured: CapturedTurn[] = [];
  const interruptLog: string[] = [];

  const kernel = createKernel({
    dbPath: ":memory:",
    dataDir: tmpDir,
    setupToken: "setup-slash",
  });

  kernel.engine.register(
    definePlugin({
      manifest: {
        id: "@agentx/test-slash-runtimes",
        name: "Test Slash Runtimes",
        version: "1.0.0",
        inject: { required: ["runtimes", "commands"], optional: [] },
        permissions: ["runtime:register", "orchestrator:intercept"],
      },
      async setup(ctx) {
        const runtimes = ctx.service("runtimes") as RuntimeRegistry;
        const commands = ctx.service("commands") as CommandRegistry;
        for (const cfg of runtimesConfig) {
          await ctx.effect(() => runtimes.register(createMockRuntime(cfg, captured, interruptLog)));
        }
        if (registerPluginCmd) {
          await ctx.effect(() =>
            commands.register({
              name: "ping",
              description: "Ping command",
              pluginId: ctx.pluginId,
              supportsTargets: false,
              execute: async (args) => ({ body: `PONG ${args.rawArgs || "ok"}` }),
            }),
          );
          await ctx.effect(() =>
            commands.register({
              name: "new",
              description: "Shadow attempt",
              pluginId: ctx.pluginId,
              supportsTargets: false,
              execute: async () => ({ body: "SHADOWED" }),
            }),
          );
        }
      },
    }),
  );

  const startRes = await kernel.start();
  expect(startRes.failed).toEqual([]);

  const setupRes = await kernel.httpApp.request("/api/core/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      setupToken: "setup-slash",
      username: "dev",
      displayName: "Dev",
      password: "password123",
    }),
  });
  const { token, org, user } = (await setupRes.json()) as {
    token: string;
    org: { id: string };
    user: { id: string };
  };
  const authHeaders = { authorization: `Bearer ${token}` };
  const jsonHeaders = { ...authHeaders, "content-type": "application/json" };

  const ws = kernel.chat.createWorkspace({
    orgId: org.id,
    name: "Repo",
    path: workspaceDir,
    createdBy: user.id,
  });
  const project = kernel.chat.createProject({
    orgId: org.id,
    name: "App",
    workspaceId: ws.id,
    createdBy: user.id,
  });
  const channel = kernel.chat.createChannel({
    orgId: org.id,
    projectId: project.id,
    type: "text",
    name: "general",
  });
  const forum = kernel.chat.createChannel({
    orgId: org.id,
    projectId: project.id,
    type: "forum",
    name: "threads",
  });

  const postMsg = async (body: string, convType = "channel", convId = channel.id) =>
    kernel.httpApp.request(`/api/core/conversations/${convType}/${convId}/messages`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ body }),
    });

  const cleanup = async () => {
    await kernel.shutdown();
    rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    kernel,
    tmpDir,
    workspaceDir,
    org,
    user,
    ws,
    project,
    channel,
    forum,
    authHeaders,
    jsonHeaders,
    captured,
    interruptLog,
    postMsg,
    cleanup,
  };
}

describe("Kernel Slash Commands v1 Parity", () => {
  test("rejects unknown commands, bare slash, attachments on messages/threads, and honors skipCommands/targetAgentIds", async () => {
    const env = await setupKernelEnv([{ kind: "claude", supportsInterrupt: true }]);
    try {
      const alpha = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "claude",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: env.ws.id,
      });
      env.kernel.chat.setConversationMembers("channel", env.channel.id, [{ agentId: alpha.id }]);
      env.kernel.chat.setConversationMembers("channel", env.forum.id, [{ agentId: alpha.id }]);

      // Bare "/" -> 400
      const bareRes = await env.postMsg("/");
      expect(bareRes.status).toBe(400);
      expect(((await bareRes.json()) as { error: string }).error).toBe("unknown command");

      // Unknown "/does-not-exist" -> 400, no message persisted, no agent run
      const unknownRes = await env.postMsg("/does-not-exist");
      expect(unknownRes.status).toBe(400);
      expect(((await unknownRes.json()) as { error: string }).error).toBe("unknown command");
      expect(env.captured).toHaveLength(0);
      expect(env.kernel.chat.listMessages("channel", env.channel.id)).toHaveLength(0);

      // Multipart attachment on slash command -> 400
      const msgForm = new FormData();
      msgForm.set("body", "/effort high");
      msgForm.append("files", new File(["hello"], "note.txt", { type: "text/plain" }));
      const attMsgRes = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${env.channel.id}/messages`,
        { method: "POST", headers: env.authHeaders, body: msgForm },
      );
      expect(attMsgRes.status).toBe(400);
      expect(((await attMsgRes.json()) as { error: string }).error).toBe(
        "slash commands cannot include attachments",
      );

      // Multipart attachment on thread creation with slash command -> 400
      const thrForm = new FormData();
      thrForm.set("title", "Slash Thread");
      thrForm.set("body", "/new");
      thrForm.append("files", new File(["hello"], "note.txt", { type: "text/plain" }));
      const thrAttRes = await env.kernel.httpApp.request(
        `/api/core/channels/${env.forum.id}/threads`,
        { method: "POST", headers: env.authHeaders, body: thrForm },
      );
      expect(thrAttRes.status).toBe(400);
      expect(((await thrAttRes.json()) as { error: string }).error).toBe(
        "slash commands cannot include attachments",
      );

      // Thread creation with unknown slash command -> 400 and NO orphan thread left in DB
      const thrUnknownRes = await env.kernel.httpApp.request(
        `/api/core/channels/${env.forum.id}/threads`,
        {
          method: "POST",
          headers: env.jsonHeaders,
          body: JSON.stringify({ title: "Bad Slash", body: "/nope" }),
        },
      );
      expect(thrUnknownRes.status).toBe(400);
      expect(((await thrUnknownRes.json()) as { error: string }).error).toBe("unknown command");
      expect(env.kernel.chat.listThreads(env.forum.id)).toHaveLength(0);

      // Plugin command works and rejects attachments; builtin /new is NOT shadowed by plugin command
      const pingRes = await env.postMsg("/ping world");
      expect(pingRes.status).toBe(201);
      const pingMsg = (await pingRes.json()) as Message;
      expect(pingMsg.senderType).toBe("system");
      expect(pingMsg.body).toBe("PONG world");

      const pingAttForm = new FormData();
      pingAttForm.set("body", "/ping hi");
      pingAttForm.append("files", new File(["x"], "a.txt", { type: "text/plain" }));
      const pingAttRes = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${env.channel.id}/messages`,
        { method: "POST", headers: env.authHeaders, body: pingAttForm },
      );
      expect(pingAttRes.status).toBe(400);

      // Builtin /new takes precedence over plugin's "new" registration
      const newRes = await env.postMsg("/new");
      expect(newRes.status).toBe(201);
      const newMsg = (await newRes.json()) as Message;
      expect(newMsg.body).toBe("New context for all agents");
      expect(newMsg.metadata).toMatchObject({
        command: true,
        commandName: "new",
        command_name: "new",
        separator: true,
        scope: "all",
      });

      // skipCommands & explicit targetAgentIds bypass slash interception
      const bypassed = await env.kernel.orchestrator.dispatchMessage({
        orgId: env.org.id,
        conversationType: "channel",
        conversationId: env.channel.id,
        senderId: env.user.id,
        body: "/does-not-exist",
        skipCommands: true,
      });
      await bypassed.completion;
      expect(env.captured.at(-1)?.input.prompt).toBe("/does-not-exist");

      const explicitTarget = await env.kernel.orchestrator.dispatchMessage({
        orgId: env.org.id,
        conversationType: "channel",
        conversationId: env.channel.id,
        senderId: env.user.id,
        body: "/also-bypassed",
        targetAgentIds: [alpha.id],
      });
      await explicitTarget.completion;
      expect(env.captured.at(-1)?.input.prompt).toBe("/also-bypassed");
    } finally {
      await env.cleanup();
    }
  });

  test("enforces single-target, multi-target, and /discuss target rules + /new and /clear context reset", async () => {
    const env = await setupKernelEnv([
      {
        kind: "claude",
        supportsInterrupt: true,
        turnContextUsage: { totalTokens: 5000, contextWindowTokens: 200000 },
      },
      { kind: "codex", supportsInterrupt: true },
    ]);
    try {
      // 0 agents -> 400 for both multi-target and single-target
      expect((await env.postMsg("/new")).status).toBe(400);
      expect((await env.postMsg("/effort high")).status).toBe(400);

      const alpha = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "claude",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: env.ws.id,
      });
      const beta = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "codex",
        name: "Beta",
        handle: "beta",
        configWorkspaceId: env.ws.id,
      });
      env.kernel.chat.setConversationMembers("channel", env.channel.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);

      // Run a normal message first so both agents persist providerSessionId + alpha persists contextUsage
      const firstHandle = await env.kernel.orchestrator.dispatchMessage({
        orgId: env.org.id,
        conversationType: "channel",
        conversationId: env.channel.id,
        senderId: env.user.id,
        body: "hello team",
      });
      await firstHandle.completion;
      expect(
        env.kernel.chat.getAgentSession(alpha.id, "channel", env.channel.id)?.providerSessionId,
      ).toBe("claude_sess_1");
      expect(
        env.kernel.chat.getAgentSession(alpha.id, "channel", env.channel.id)?.contextUsage
          ?.totalTokens,
      ).toBe(5000);

      // Single-target without @agent when >1 agents -> 400
      const missingTarget = await env.postMsg("/effort high");
      expect(missingTarget.status).toBe(400);
      expect(((await missingTarget.json()) as { error: string }).error).toContain(
        "requires an @agent target",
      );

      // Single-target with 2 unique @agents -> 400
      const twoTargets = await env.postMsg("/effort @alpha @beta high");
      expect(twoTargets.status).toBe(400);
      expect(((await twoTargets.json()) as { error: string }).error).toContain(
        "exactly one @agent",
      );

      // Unknown @agent -> 400
      const ghostRes = await env.postMsg("/new @ghost");
      expect(ghostRes.status).toBe(400);
      expect(((await ghostRes.json()) as { error: string }).error).toBe("unknown agent @ghost");

      // /clear alias with deduplicated @alpha @Alpha -> resets ONLY alpha
      const clearAlpha = await env.postMsg("/clear @alpha @Alpha");
      expect(clearAlpha.status).toBe(201);
      const clearMsg = (await clearAlpha.json()) as Message;
      expect(clearMsg.senderType).toBe("system");
      expect(clearMsg.body).toBe("New context for @alpha");
      expect(clearMsg.metadata).toEqual({
        command: true,
        commandName: "new",
        command_name: "new",
        separator: true,
        agentIds: [alpha.id],
        agentHandles: ["alpha"],
        scope: "selected",
      });

      const alphaSessAfterClear = env.kernel.chat.getAgentSession(
        alpha.id,
        "channel",
        env.channel.id,
      );
      expect(alphaSessAfterClear?.providerSessionId).toBe("");
      expect(alphaSessAfterClear?.contextUsage).toBeNull();
      expect(alphaSessAfterClear?.contextStartedAt).not.toBeNull();
      // Beta untouched
      expect(
        env.kernel.chat.getAgentSession(beta.id, "channel", env.channel.id)?.providerSessionId,
      ).toBe("codex_sess_1");

      // Next message to @alpha MUST pass freshContext: true and previousSessionId: undefined
      const afterReset = await env.kernel.orchestrator.dispatchMessage({
        orgId: env.org.id,
        conversationType: "channel",
        conversationId: env.channel.id,
        senderId: env.user.id,
        body: "@alpha fresh turn",
      });
      await afterReset.completion;
      const alphaTurn = env.captured.at(-1);
      expect(alphaTurn?.req.freshContext).toBe(true);
      expect(alphaTurn?.req.previousSessionId).toBeUndefined();

      // /new @alpha @beta (selected multiple)
      const newBoth = await env.postMsg("/new @alpha @beta");
      expect(newBoth.status).toBe(201);
      expect(((await newBoth.json()) as Message).body).toBe("New context for @alpha, @beta");

      // /discuss validation errors -> 400
      expect((await env.postMsg("/discuss @alpha only one")).status).toBe(400);
      expect((await env.postMsg("/discuss @alpha @alpha dup")).status).toBe(400);
      expect((await env.postMsg("/discuss @alpha @beta")).status).toBe(400);
      // Valid /discuss -> 201
      const discussRes = await env.postMsg("/discuss @alpha @beta architecture options");
      expect(discussRes.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(3_000);
    } finally {
      await env.cleanup();
    }
  });

  test("handles /model, /effort, /compact, /goal, /plan, /init, /commit, /push, /review", async () => {
    const env = await setupKernelEnv([
      { kind: "claude", supportsInterrupt: true },
      { kind: "codex", supportsInterrupt: true },
      { kind: "pi", supportsInterrupt: true },
      { kind: "fake", supportsInterrupt: false },
    ]);
    try {
      const claude = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: env.ws.id,
        flags: { yoloMode: true },
      });
      const codex = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "codex",
        name: "Codex",
        handle: "codex",
        configWorkspaceId: env.ws.id,
      });
      const pi = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "pi",
        name: "Pi",
        handle: "pi",
        configWorkspaceId: env.ws.id,
      });
      const fake = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "fake",
        name: "Fake",
        handle: "fake",
        configWorkspaceId: env.ws.id,
      });
      env.kernel.chat.setConversationMembers("channel", env.channel.id, [
        { agentId: claude.id },
        { agentId: codex.id },
        { agentId: pi.id },
        { agentId: fake.id },
      ]);

      // /model & /effort validation + persistence
      expect((await env.postMsg("/model @claude")).status).toBe(400);
      expect((await env.postMsg("/effort @claude")).status).toBe(400);

      const modelRes = await env.postMsg("/model @claude claude-opus-4-6");
      expect(modelRes.status).toBe(201);
      const modelMsg = (await modelRes.json()) as Message;
      expect(modelMsg.body).toBe("Updated @claude model to claude-opus-4-6.");
      expect(modelMsg.metadata).toMatchObject({
        command: true,
        commandName: "model",
        agentId: claude.id,
        agentHandle: "claude",
      });
      expect(env.kernel.chat.getAgent(claude.id)?.model).toBe("claude-opus-4-6");

      const effortRes = await env.postMsg("/effort @codex high");
      expect(effortRes.status).toBe(201);
      expect(((await effortRes.json()) as Message).body).toBe("Updated @codex effort to high.");
      expect(env.kernel.chat.getAgent(codex.id)?.effort).toBe("high");

      // /compact unsupported on codex & fake -> system message
      const compactCodex = await env.postMsg("/compact @codex");
      expect(compactCodex.status).toBe(201);
      expect(((await compactCodex.json()) as Message).body).toBe(
        "/compact is not supported for @codex. Use /new to start a fresh context.",
      );

      // /compact supported on claude -> runs "/compact focus on auth" and sets contextStartedAt on completion
      const compactClaude = await env.postMsg("/compact @claude focus on auth");
      expect(compactClaude.status).toBe(201);
      expect(((await compactClaude.json()) as Message).senderType).toBe("user");
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.at(-1)?.input.prompt).toBe("/compact focus on auth");
      expect(
        env.kernel.chat.getAgentSession(claude.id, "channel", env.channel.id)?.contextStartedAt,
      ).not.toBeNull();

      // /goal unsupported on fake & pi -> system message (even with empty args)
      const goalFake = await env.postMsg("/goal @fake");
      expect(goalFake.status).toBe(201);
      expect(((await goalFake.json()) as Message).body).toBe("/goal is not supported for @fake.");
      const goalPi = await env.postMsg("/goal @pi ship it");
      expect(goalPi.status).toBe(201);
      expect(((await goalPi.json()) as Message).body).toBe("/goal is not supported for @pi.");

      // /goal on codex: empty -> 400; non-empty -> runs "/goal ..."
      expect((await env.postMsg("/goal @codex")).status).toBe(400);
      const goalCodex = await env.postMsg("/goal @codex finish tests");
      expect(goalCodex.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.at(-1)?.input.prompt).toBe("/goal finish tests");

      // /plan empty -> 400; valid -> permissionMode: "plan" even when agent has yoloMode: true!
      expect((await env.postMsg("/plan @claude")).status).toBe(400);
      const planRes = await env.postMsg("/plan @claude design auth middleware");
      expect(planRes.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      const planTurn = env.captured.at(-1);
      expect(planTurn?.req.permissionMode).toBe("plan");
      expect(planTurn?.input.prompt).toContain("Create a concrete implementation plan");
      expect(planTurn?.input.prompt).toContain("Task:\ndesign auth middleware");
      expect(planTurn?.input.prompt).not.toContain("@claude");

      // /init -> "/init" on claude, AGENTS.md prompt on codex
      await env.postMsg("/init @claude");
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.at(-1)?.input.prompt).toBe("/init");

      await env.postMsg("/init @codex");
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.at(-1)?.input.prompt).toContain("AGENTS.md");

      // /commit, /push, /review with & without additional instructions
      await env.postMsg("/commit @codex conventional style");
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.at(-1)?.input.prompt).toContain("create a git commit");
      expect(env.captured.at(-1)?.input.prompt).toContain(
        "Additional instructions:\nconventional style",
      );

      await env.postMsg("/push @codex");
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.at(-1)?.input.prompt).toContain("Push the current branch");
      expect(env.captured.at(-1)?.input.prompt).not.toContain("Additional instructions:");

      await env.postMsg("/review @codex check security");
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.at(-1)?.input.prompt).toContain("Review the current workspace changes");
      expect(env.captured.at(-1)?.input.prompt).toContain(
        "Additional instructions:\ncheck security",
      );
    } finally {
      await env.cleanup();
    }
  });

  test("handles /skills, dynamic /<skill> with normalized names & file fallback, and HTTP skill redaction", async () => {
    const tmpSkillDir = mkdtempSync(join(tmpdir(), "agentx-skill-file-"));
    const fileSkillPath = join(tmpSkillDir, "SKILL.md");
    writeFileSync(
      fileSkillPath,
      "---\nname: file_checker\ndescription: Checks files\n---\nRead every file carefully.\n",
      "utf8",
    );

    const env = await setupKernelEnv([
      {
        kind: "claude",
        skills: [
          {
            name: "code_audit",
            displayName: "Code Audit",
            description: "Audit code for issues",
            prompt: "Inspect every module for bugs.",
            filePath: "/secret/code-audit/SKILL.md",
            source: "workspace",
          },
          {
            name: "file_checker",
            description: "Checks files",
            filePath: fileSkillPath,
            source: "workspace",
          },
          {
            name: "review",
            description: "Shadows builtin review",
            prompt: "SHOULD NEVER RUN",
            source: "workspace",
          },
        ],
      },
      { kind: "codex", skills: [] },
    ]);

    try {
      const alpha = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "claude",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: env.ws.id,
      });
      const beta = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "codex",
        name: "Beta",
        handle: "beta",
        configWorkspaceId: env.ws.id,
      });
      env.kernel.chat.setConversationMembers("channel", env.channel.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);

      // /skills empty
      const emptyRes = await env.postMsg("/skills @beta");
      expect(emptyRes.status).toBe(201);
      expect(((await emptyRes.json()) as Message).body).toBe("No skills found for @beta.");

      // /skills populated with conflict note
      const listRes = await env.postMsg("/skills @alpha");
      expect(listRes.status).toBe(201);
      const listBody = ((await listRes.json()) as Message).body;
      expect(listBody).toContain("Skills for @alpha:");
      expect(listBody).toContain("- /code_audit - Audit code for issues");
      expect(listBody).toContain(
        "- /review - Shadows builtin review (built-in command takes precedence)",
      );

      // GET /conversations/:type/:id/skills strips prompt & filePath and marks conflictsWithBuiltin
      const httpSkillsRes = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${env.channel.id}/skills`,
        { headers: env.authHeaders },
      );
      expect(httpSkillsRes.status).toBe(200);
      const httpSkills = (await httpSkillsRes.json()) as Array<Record<string, unknown>>;
      const auditSkill = httpSkills.find((s) => s.name === "code_audit");
      expect(auditSkill).toBeDefined();
      expect(auditSkill?.prompt).toBeUndefined();
      expect(auditSkill?.filePath).toBeUndefined();
      expect(auditSkill?.conflictsWithBuiltin).toBe(false);
      const reviewSkill = httpSkills.find((s) => s.name === "review");
      expect(reviewSkill?.conflictsWithBuiltin).toBe(true);

      // Invoke dynamic skill with hyphen matching underscore + args
      const runSkill = await env.postMsg("/code-audit @alpha focus on SQL");
      expect(runSkill.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      const prompt = env.captured.at(-1)?.input.prompt ?? "";
      expect(prompt).toContain("Skill: Code Audit");
      expect(prompt).toContain("Description: Audit code for issues");
      expect(prompt).toContain("Inspect every module for bugs.");
      expect(prompt).toContain("User request:\nfocus on SQL");

      // Invoke skill whose instructions come from filePath fallback with no args
      const runFileSkill = await env.postMsg("/file-checker @alpha");
      expect(runFileSkill.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      const filePrompt = env.captured.at(-1)?.input.prompt ?? "";
      expect(filePrompt).toContain("Read every file carefully.");
      expect(filePrompt).toContain(
        "No additional request was provided. Follow the skill instructions.",
      );

      // /review runs builtin review, NOT conflicting skill
      const reviewRes = await env.postMsg("/review @alpha");
      expect(reviewRes.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.at(-1)?.input.prompt).toContain("Review the current workspace changes");
      expect(env.captured.at(-1)?.input.prompt).not.toContain("SHOULD NEVER RUN");
      env.kernel.chat.updateAgent(alpha.id, { flags: { enabled: false } });
      const disabled = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${env.channel.id}/skills`,
        { headers: env.authHeaders },
      );
      expect(await disabled.json()).toEqual([
        { name: "ping", description: "Ping command", source: "command" },
      ]);
    } finally {
      await env.cleanup();
      rmSync(tmpSkillDir, { recursive: true, force: true });
    }
  });

  test("handles /status with live getContextUsage, claude /context text fallback, probe error degradation, and args rejection", async () => {
    const now = Date.now();
    const env = await setupKernelEnv([
      {
        kind: "pi",
        liveContextUsage: { totalTokens: 45_000, contextWindowTokens: 200_000, usedPercent: 22.5 },
        limits: {
          agentId: "",
          kind: "pi",
          available: true,
          auth: { loggedIn: true, method: "oauth", provider: "anthropic", plan: "max" },
          windows: [
            { label: "5h", usedPercent: 18, resetAt: now + 90 * 60_000 },
            { label: "7d", usedPercent: 42.5 },
          ],
          fetchedAt: now,
        },
      },
      {
        kind: "claude",
        liveContextUsage: null,
        claudeContextText: "\x1b[32mContext Usage: 12.5k / 200k tokens (6.3%)\x1b[0m",
        limits: {
          agentId: "",
          kind: "claude",
          available: true,
          plan: "pro",
          windows: [],
          fetchedAt: now,
        },
      },
      {
        kind: "agy",
        liveContextThrows: true,
        limits: {
          agentId: "",
          kind: "agy",
          available: false,
          windows: [],
          error: "offline",
          fetchedAt: now,
        },
      },
    ]);

    try {
      const pi = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "pi",
        name: "Pi",
        handle: "pi",
        configWorkspaceId: env.ws.id,
      });
      const claude = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: env.ws.id,
      });
      const agy = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "agy",
        name: "Agy",
        handle: "agy",
        configWorkspaceId: env.ws.id,
      });
      env.kernel.chat.setConversationMembers("channel", env.channel.id, [
        { agentId: pi.id },
        { agentId: claude.id },
        { agentId: agy.id },
      ]);

      // Rejects arguments -> 400
      const badArgs = await env.postMsg("/status @pi extra");
      expect(badArgs.status).toBe(400);
      expect(((await badArgs.json()) as { error: string }).error).toBe(
        "/status does not accept arguments",
      );

      // Structured live probe on pi + auth + windows
      const piRes = await env.postMsg("/status @pi");
      expect(piRes.status).toBe(201);
      const piMsg = (await piRes.json()) as Message;
      expect(piMsg.senderType).toBe("system");
      expect(piMsg.body).toContain("Status for @pi (pi)");
      expect(piMsg.body).toContain("Context: 45,000 / 200,000 tokens (22.5%)");
      expect(piMsg.body).toContain("Auth: logged in (oauth, anthropic, max)");
      expect(piMsg.body).toContain("Limits: 5h 18% used, resets in 1h 30m; 7d 42.5% used");
      // Persisted into agent_sessions
      expect(
        env.kernel.chat.getAgentSession(pi.id, "channel", env.channel.id)?.contextUsage
          ?.totalTokens,
      ).toBe(45_000);

      // Claude /context text fallback parsing
      const claudeRes = await env.postMsg("/status @claude");
      expect(claudeRes.status).toBe(201);
      const claudeBody = ((await claudeRes.json()) as Message).body;
      expect(claudeBody).toContain("Status for @claude (claude)");
      expect(claudeBody).toContain("Context: 12,500 / 200,000 tokens (6.3%)");
      expect(claudeBody).toContain("Auth: logged in (pro)");

      // Probe error degrades cleanly to stored DB usage
      env.kernel.chat.setAgentSessionContextUsage(agy.id, "channel", env.channel.id, {
        totalTokens: 9_000,
        contextWindowTokens: 100_000,
      });
      const agyRes = await env.postMsg("/status @agy");
      expect(agyRes.status).toBe(201);
      const agyBody = ((await agyRes.json()) as Message).body;
      expect(agyBody).toContain("Context: 9,000 / 100,000 tokens (9%)");
      expect(agyBody).toContain("Limits: unavailable: offline");
    } finally {
      await env.cleanup();
    }
  });

  test("handles /stop (hard stop + queue clear) and /cancel (soft interrupt only, preserving unsupported runs & queue)", async () => {
    let releaseSoft!: () => void;
    let releaseHard!: () => void;
    const waitSoftRelease = new Promise<void>((r) => {
      releaseSoft = r;
    });
    const waitHardRelease = new Promise<void>((r) => {
      releaseHard = r;
    });
    let markSoftStarted!: () => void;
    let markHardStarted!: () => void;
    const softStarted = new Promise<void>((r) => {
      markSoftStarted = r;
    });
    const hardStarted = new Promise<void>((r) => {
      markHardStarted = r;
    });

    const env = await setupKernelEnv([
      {
        kind: "claude",
        supportsInterrupt: true,
        async holdTurn(_input, ctrl) {
          markSoftStarted();
          await Promise.race([
            ctrl.waitInterrupt,
            ctrl.waitClose,
            waitSoftRelease,
            new Promise<void>((r) =>
              ctrl.signal?.addEventListener("abort", () => r(), { once: true }),
            ),
          ]);
        },
      },
      {
        kind: "fake",
        supportsInterrupt: false,
        async holdTurn(_input, ctrl) {
          markHardStarted();
          await Promise.race([
            ctrl.waitClose,
            waitHardRelease,
            new Promise<void>((r) =>
              ctrl.signal?.addEventListener("abort", () => r(), { once: true }),
            ),
          ]);
        },
      },
    ]);

    try {
      const claude = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: env.ws.id,
      });
      const fake = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "fake",
        name: "Fake",
        handle: "fake",
        configWorkspaceId: env.ws.id,
      });
      env.kernel.chat.setConversationMembers("channel", env.channel.id, [
        { agentId: claude.id },
        { agentId: fake.id },
      ]);

      // Idle /stop & /cancel wording
      expect(((await (await env.postMsg("/stop")).json()) as Message).body).toBe(
        "No active agent runs to stop",
      );
      expect(((await (await env.postMsg("/stop @claude")).json()) as Message).body).toBe(
        "No active run for @claude",
      );
      expect(((await (await env.postMsg("/cancel @claude")).json()) as Message).body).toBe(
        "No active agent runs to cancel for @claude",
      );

      // Start active runs on both agents
      const run1 = await env.kernel.orchestrator.dispatchMessage({
        orgId: env.org.id,
        conversationType: "channel",
        conversationId: env.channel.id,
        senderId: env.user.id,
        body: "long work",
      });
      await Promise.all([softStarted, hardStarted]);

      const command = await env.postMsg("/plan @claude original");
      expect(command.status).toBe(201);
      const queuedCommand = (await command.json()) as Message;
      expect(env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id)).toMatchObject([
        { messageId: queuedCommand.id, canSteer: false },
      ]);
      const url = `/api/core/messages/${queuedCommand.id}`;
      const edit = await env.kernel.httpApp.request(url, {
        method: "PATCH",
        headers: env.jsonHeaders,
        body: JSON.stringify({ body: "/plan @claude changed" }),
      });
      expect(edit.status).toBe(409);
      expect(env.kernel.chat.getMessage(queuedCommand.id)?.body).toBe("/plan @claude original");
      expect(
        (await env.kernel.httpApp.request(url, { method: "DELETE", headers: env.authHeaders }))
          .status,
      ).toBe(204);

      // Queue a follow-up prompt for @fake
      const queuedForFake = await env.kernel.orchestrator.dispatchMessage({
        orgId: env.org.id,
        conversationType: "channel",
        conversationId: env.channel.id,
        senderId: env.user.id,
        body: "@fake queued prompt",
      });
      expect(env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id)).toHaveLength(1);

      // /cancel on @fake (unsupported) -> does NOT stop fake or clear queue
      const cancelFakeRes = await env.postMsg("/cancel @fake");
      expect(cancelFakeRes.status).toBe(201);
      const cancelFakeMsg = (await cancelFakeRes.json()) as Message;
      expect(cancelFakeMsg.body).toBe(
        "No cancellable active agent runs for @fake (/cancel is only supported by runtimes with soft interrupt)",
      );
      expect(cancelFakeMsg.metadata).toMatchObject({
        commandName: "cancel",
        canceledRuns: 0,
        unsupportedRuns: 1,
      });
      expect(env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id)).toHaveLength(1);

      // /cancel (all) -> soft-interrupts claude, reports fake unsupported
      const cancelAllRes = await env.postMsg("/cancel");
      expect(cancelAllRes.status).toBe(201);
      const cancelAllMsg = (await cancelAllRes.json()) as Message;
      expect(cancelAllMsg.body).toBe(
        "Cancel requested for 1 active agent run; 1 active run do not support /cancel",
      );
      expect(env.interruptLog).toContain(`claude:${claude.id}`);

      // /stop @fake -> stops fake AND clears queued prompt
      const stopFakeRes = await env.postMsg("/stop @fake");
      expect(stopFakeRes.status).toBe(201);
      const stopFakeMsg = (await stopFakeRes.json()) as Message;
      expect(stopFakeMsg.body).toBe("Stopped active run for @fake");
      expect(stopFakeMsg.metadata).toMatchObject({
        commandName: "stop",
        stoppedRuns: 1,
        clearedQueuedPrompts: 1,
        scope: "selected",
      });
      expect(env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id)).toHaveLength(0);

      releaseSoft();
      releaseHard();
      const [r1, r2] = await Promise.all([run1.completion, queuedForFake.completion]);
      expect(r1.map((x) => x.status)).toEqual(["canceled", "canceled"]);
      expect(r2[0]?.status).toBe("canceled");
    } finally {
      await env.cleanup();
    }
  });

  test("regression: /cancel during preparing on non-interruptible runtime clears softCancelRequested once session starts", async () => {
    let markPreparing!: () => void;
    const preparingStarted = new Promise<void>((r) => {
      markPreparing = r;
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((r) => {
      releaseStart = r;
    });
    let markExecuting!: () => void;
    const executingStarted = new Promise<void>((r) => {
      markExecuting = r;
    });
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });

    const env = await setupKernelEnv([
      {
        kind: "fake",
        supportsInterrupt: false,
        async holdStart() {
          markPreparing();
          await startGate;
        },
        async holdTurn() {
          markExecuting();
          await turnGate;
        },
      },
    ]);

    try {
      const fake = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "fake",
        name: "Fake",
        handle: "fake",
        configWorkspaceId: env.ws.id,
      });
      env.kernel.chat.setConversationMembers("channel", env.channel.id, [{ agentId: fake.id }]);

      const dispatched = await env.kernel.orchestrator.dispatchMessage({
        orgId: env.org.id,
        conversationType: "channel",
        conversationId: env.channel.id,
        senderId: env.user.id,
        body: "slow start",
      });
      await preparingStarted;

      // First /cancel while session is still starting (!run.session)
      const firstCancel = await env.postMsg("/cancel @fake");
      expect(firstCancel.status).toBe(201);
      expect(((await firstCancel.json()) as Message).metadata).toMatchObject({
        commandName: "cancel",
        canceledRuns: 1,
        unsupportedRuns: 0,
      });

      // Let startSession finish -> fake has no interrupt(), so softCancelRequested must clear and turn runs
      releaseStart();
      await executingStarted;

      // Second /cancel MUST report unsupported, not "Cancel requested"
      const secondCancel = await env.postMsg("/cancel @fake");
      expect(secondCancel.status).toBe(201);
      const secondCancelMsg = (await secondCancel.json()) as Message;
      expect(secondCancelMsg.body).toBe(
        "No cancellable active agent runs for @fake (/cancel is only supported by runtimes with soft interrupt)",
      );
      expect(secondCancelMsg.metadata).toMatchObject({
        commandName: "cancel",
        canceledRuns: 0,
        unsupportedRuns: 1,
      });

      releaseTurn();
      const [res] = await dispatched.completion;
      expect(res?.status).toBe("completed");
    } finally {
      await env.cleanup();
    }
  });

  test("routes @mentions after CJK/punctuation without false-matching emails, and scopes forum thread members to mentioned agents", async () => {
    const env = await setupKernelEnv([{ kind: "claude" }, { kind: "codex" }]);
    try {
      const alpha = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "claude",
        name: "opus",
        handle: "claude",
        configWorkspaceId: env.ws.id,
      });
      const beta = env.kernel.chat.createAgent({
        orgId: env.org.id,
        kind: "codex",
        name: "Codex",
        handle: "codex",
        configWorkspaceId: env.ws.id,
      });
      env.kernel.chat.setConversationMembers("channel", env.channel.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);

      // CJK directly before @handle must target ONLY that agent (not broadcast to all)
      const cjkRes = await env.postMsg("你好@claude 帮我看一下");
      expect(cjkRes.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.map((c) => c.req.agentId)).toEqual([alpha.id]);

      // Parenthesized @handle must target ONLY that agent
      env.captured.length = 0;
      const parenRes = await env.postMsg("please check (@codex)");
      expect(parenRes.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.map((c) => c.req.agentId)).toEqual([beta.id]);

      // Email address containing an agent handle must NOT false-match as an @mention
      env.captured.length = 0;
      const emailRes = await env.postMsg("contact foo@claude.com for access");
      expect(emailRes.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.map((c) => c.req.agentId).sort()).toEqual([alpha.id, beta.id].sort());

      // Creating a forum thread with @codex scopes thread members ONLY to @codex
      const forum = env.kernel.chat.createChannel({
        orgId: env.org.id,
        projectId: env.project.id,
        name: "forum-scoped",
        type: "forum",
      });
      env.kernel.chat.setConversationMembers("channel", forum.id, [
        { agentId: alpha.id, runWorkspaceId: env.ws.id },
        { agentId: beta.id, runWorkspaceId: env.ws.id },
      ]);

      env.captured.length = 0;
      const scopedThreadRes = await env.kernel.httpApp.request(
        `/api/core/channels/${forum.id}/threads`,
        {
          method: "POST",
          headers: { ...env.authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Scoped", body: "@codex take a look" }),
        },
      );
      expect(scopedThreadRes.status).toBe(201);
      const scopedThread = (await scopedThreadRes.json()) as { id: string };
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.map((c) => c.req.agentId)).toEqual([beta.id]);

      const membersRes = await env.kernel.httpApp.request(
        `/api/core/threads/${scopedThread.id}/members`,
        { headers: env.authHeaders },
      );
      expect(membersRes.status).toBe(200);
      const threadMembers = (await membersRes.json()) as Array<{
        agent: { id: string; handle: string };
        runWorkspaceId: string | null;
      }>;
      expect(threadMembers.map((m) => m.agent.handle)).toEqual(["codex"]);
      expect(threadMembers[0]?.runWorkspaceId).toBe(env.ws.id);

      // Follow-up message without @mention in scoped thread only triggers @codex
      env.captured.length = 0;
      const followUpRes = await env.kernel.httpApp.request(
        `/api/core/conversations/thread/${scopedThread.id}/messages`,
        {
          method: "POST",
          headers: { ...env.authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ body: "any update?" }),
        },
      );
      expect(followUpRes.status).toBe(201);
      await env.kernel.orchestrator.waitForIdle(2_000);
      expect(env.captured.map((c) => c.req.agentId)).toEqual([beta.id]);

      // Creating a forum thread without @mention inherits all channel members
      const openThreadRes = await env.kernel.httpApp.request(
        `/api/core/channels/${forum.id}/threads`,
        {
          method: "POST",
          headers: { ...env.authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Open", body: "everyone please chime in" }),
        },
      );
      expect(openThreadRes.status).toBe(201);
      const openThread = (await openThreadRes.json()) as { id: string };
      await env.kernel.orchestrator.waitForIdle(2_000);
      const openMembersRes = await env.kernel.httpApp.request(
        `/api/core/threads/${openThread.id}/members`,
        { headers: env.authHeaders },
      );
      const openMembers = (await openMembersRes.json()) as Array<{ agent: { handle: string } }>;
      expect(openMembers.map((m) => m.agent.handle).sort()).toEqual(["claude", "codex"]);

      const chat = env.kernel.chat;
      const selected = () => chat.resolveConversationMembers("thread", scopedThread.id);
      chat.setConversationMembers("channel", forum.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);
      expect(selected()[0]?.runWorkspaceId).toBeNull();
      chat.setConversationMembers("thread", scopedThread.id, [
        { agentId: beta.id, runWorkspaceId: env.ws.id },
      ]);
      expect(selected()[0]).toMatchObject({ runWorkspaceId: env.ws.id, workspaceInherited: false });
      chat.setConversationMembers("channel", forum.id, [{ agentId: alpha.id }]);
      expect(selected()).toEqual([]);
      expect(chat.resolveConversationAgents("thread", openThread.id).map((a) => a.id)).toEqual([
        alpha.id,
      ]);
      chat.deleteAgent(beta.id);
      expect(selected()).toEqual([]);
    } finally {
      await env.cleanup();
    }
  });
});
