import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createPiRuntimePlugin } from "@agentx/plugin-runtime-pi";

function hasPiBinary(): boolean {
  return Boolean(Bun.which("pi"));
}

function buildChatSse(id: string, text: string, promptTokens: number, completionTokens: number) {
  const chunks = [
    {
      id,
      object: "chat.completion.chunk",
      created: 1,
      model: "mock-model",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id,
      object: "chat.completion.chunk",
      created: 1,
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    },
  ];
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
}

function buildToolCallSse(
  id: string,
  callId: string,
  toolName: string,
  argsJson: string,
  promptTokens: number,
  completionTokens: number,
) {
  const chunks = [
    {
      id,
      object: "chat.completion.chunk",
      created: 1,
      model: "mock-model",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name: toolName, arguments: argsJson },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id,
      object: "chat.completion.chunk",
      created: 1,
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    },
  ];
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
}

function extractLatestUserContent(parsed: Record<string, unknown>): string {
  const messages = parsed.messages;
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown } | undefined;
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((p) => (p as { text?: string } | undefined)?.text ?? "")
        .filter(Boolean)
        .join("\n");
    }
  }
  return "";
}

describe("Real Pi CLI (--mode rpc) + Local Mock OpenAI API (M2 Batch 2a)", () => {
  const maybeTest = hasPiBinary() ? test : test.skip;

  maybeTest(
    "verifies bundled agentx.ts extension, single appended systemPrompt, session resume across plugin reload, multi-call tool usage summation, real ask_user dialog, and partial-stream retry recovery against real pi binary",
    async () => {
      const agentDir = mkdtempSync(join(tmpdir(), "agentx-pi-agent-"));
      const sessionDir = mkdtempSync(join(tmpdir(), "agentx-pi-sess-"));
      const extDir = mkdtempSync(join(tmpdir(), "agentx-pi-ext-"));
      const workspaceDir = mkdtempSync(join(tmpdir(), "agentx-pi-ws-"));

      const captured: Array<{ rawBody: string; parsed: Record<string, unknown> }> = [];
      let respSeq = 0;
      let dropOnceForRetry = true;

      const mockApi = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const rawBody = await req.text();
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            // ignore
          }
          captured.push({ rawBody, parsed });
          const latestUser = extractLatestUserContent(parsed);

          // Turn 3: 2-call bash tool turn (12 tokens -> 47 tokens = 59 total)
          if (latestUser.includes("TURN3_PI_MULTI") && !rawBody.includes("call_pi_bash_1")) {
            respSeq++;
            const sse = buildToolCallSse(
              `c_${respSeq}`,
              "call_pi_bash_1",
              "bash",
              JSON.stringify({ command: "echo ok" }),
              10,
              2,
            );
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
            });
          }

          // Turn 4: real ask_user extension tool -> extension_ui_request -> answered "Ship"
          if (latestUser.includes("TURN4_PI_ASK") && !rawBody.includes("call_pi_ask_1")) {
            respSeq++;
            const sse = buildToolCallSse(
              `c_${respSeq}`,
              "call_pi_ask_1",
              "ask_user",
              JSON.stringify({ question: "Proceed deploy?", options: ["Ship", "Hold"] }),
              15,
              5,
            );
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
            });
          }

          // Turn 5: emit PARTIAL_TO_DISCARD then close SSE stream without finish_reason -> triggers real pi auto_retry!
          if (latestUser.includes("TURN5_PI_RETRY") && dropOnceForRetry) {
            dropOnceForRetry = false;
            const partialChunk = {
              id: "c_drop",
              object: "chat.completion.chunk",
              created: 1,
              model: "mock-model",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "PARTIAL_TO_DISCARD" },
                  finish_reason: null,
                },
              ],
            };
            return new Response(`data: ${JSON.stringify(partialChunk)}\n\n`, {
              status: 200,
              headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
            });
          }

          respSeq++;
          let reply = "REPLY_PI_1";
          if (latestUser.includes("TURN5_PI_RETRY")) reply = "REPLY_PI_5";
          else if (latestUser.includes("TURN4_PI_ASK")) {
            reply = rawBody.includes("User answered: Ship") ? "REPLY_PI_4_SHIP" : "REPLY_PI_4_MISS";
          } else if (latestUser.includes("TURN3_PI_MULTI")) reply = "REPLY_PI_3_MULTI";
          else if (latestUser.includes("TURN2_PI_RESUME")) reply = "REPLY_PI_2";

          const sse = buildChatSse(`c_${respSeq}`, reply, 42, 5);
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          });
        },
      });

      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            localmock: {
              baseUrl: `http://127.0.0.1:${mockApi.port}/v1`,
              api: "openai-completions",
              apiKey: "test-local-key",
              models: [
                {
                  id: "mock-model",
                  name: "Mock Model",
                  contextWindow: 128000,
                  maxTokens: 4096,
                },
              ],
            },
          },
        }),
        "utf8",
      );
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({
          defaultProvider: "localmock",
          defaultModel: "mock-model",
          retry: { enabled: true, maxRetries: 2, baseDelayMs: 50, maxDelayMs: 100 },
        }),
        "utf8",
      );

      const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-real-pi" });
      kernel.engine.register(
        createPiRuntimePlugin({
          command: "pi",
          agentDir,
          sessionDir,
          extensionDir: extDir,
          noExtensions: true,
          noSkills: true,
          noMcp: true,
          offline: true,
        }),
      );

      try {
        await kernel.start();
        const { org, user } = await kernel.auth.setupAdmin({
          setupToken: "tok-real-pi",
          username: "admin",
          displayName: "Admin",
          password: "password123",
        });
        const ws = kernel.chat.createWorkspace({
          orgId: org.id,
          name: "PiWS",
          path: workspaceDir,
          createdBy: user.id,
        });
        const prj = kernel.chat.createProject({
          orgId: org.id,
          name: "PiPrj",
          workspaceId: ws.id,
          createdBy: user.id,
        });
        const ch = kernel.chat.createChannel({
          orgId: org.id,
          projectId: prj.id,
          type: "text",
          name: "real-pi",
        });
        const agent = kernel.chat.createAgent({
          orgId: org.id,
          kind: "pi",
          name: "RealPi",
          handle: "realpi",
          model: "",
          systemPrompt: "UNIQUE_PI_PROMPT_R1",
          systemPromptMode: "append",
          configWorkspaceId: ws.id,
          env: { PI_OFFLINE: "1" },
        });
        kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

        // Turn 1: fresh session, single appended prompt, exact usage + context window
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN1_PI_HISTORY_MARKER",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);

        const sess1 = kernel.chat.getAgentSession(agent.id, "channel", ch.id);
        expect(sess1?.providerSessionId).toBeTruthy();
        const sessionId1 = sess1?.providerSessionId ?? "";
        expect(sessionId1.startsWith("pi:")).toBe(false);

        const msgs1 = kernel.chat.listMessages("channel", ch.id);
        const reply1 = msgs1.find((m) => m.senderType === "agent" && m.body === "REPLY_PI_1");
        expect(reply1).toBeDefined();
        const usage1 = reply1?.metadata.usage as
          | {
              inputTokens?: number;
              outputTokens?: number;
              totalTokens?: number;
              context?: { contextWindowTokens?: number };
            }
          | undefined;
        expect(usage1?.inputTokens).toBe(42);
        expect(usage1?.outputTokens).toBe(5);
        expect(usage1?.totalTokens).toBe(47);
        expect(usage1?.context?.contextWindowTokens).toBe(128000);
        const turn1Req = captured[captured.length - 1];
        expect((turn1Req?.rawBody.match(/UNIQUE_PI_PROMPT_R1/g) ?? []).length).toBe(1);

        // Reload pi runtime plugin -> kills old pi subprocess!
        await kernel.engine.reloadPlugin("@agentx/plugin-runtime-pi");

        // Turn 2: brand-new pi subprocess resumes sessionId1 via --session-id with full Turn 1 history!
        const reqsBeforeTurn2 = captured.length;
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN2_PI_RESUME",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);

        const sess2 = kernel.chat.getAgentSession(agent.id, "channel", ch.id);
        expect(sess2?.providerSessionId).toBe(sessionId1);
        const turn2Reqs = captured.slice(reqsBeforeTurn2);
        expect(turn2Reqs.some((r) => r.rawBody.includes("TURN1_PI_HISTORY_MARKER"))).toBe(true);
        expect((turn2Reqs[0]?.rawBody.match(/UNIQUE_PI_PROMPT_R1/g) ?? []).length).toBe(1);
        const msgs2 = kernel.chat.listMessages("channel", ch.id);
        const reply2 = msgs2.find((m) => m.senderType === "agent" && m.body === "REPLY_PI_2");
        expect(reply2).toBeDefined();
        const usage2 = reply2?.metadata.usage as { totalTokens?: number } | undefined;
        expect(usage2?.totalTokens).toBe(47);

        // Turn 3: 2-call bash tool turn (12 + 47 = 59 total tokens!)
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN3_PI_MULTI",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);

        const msgs3 = kernel.chat.listMessages("channel", ch.id);
        const reply3 = msgs3.find((m) => m.senderType === "agent" && m.body === "REPLY_PI_3_MULTI");
        expect(reply3).toBeDefined();
        const usage3 = reply3?.metadata.usage as
          | { inputTokens?: number; outputTokens?: number; totalTokens?: number }
          | undefined;
        expect(usage3?.inputTokens).toBe(52);
        expect(usage3?.outputTokens).toBe(7);
        expect(usage3?.totalTokens).toBe(59);

        // Turn 4: real ask_user extension tool -> run.input_request -> answer "Ship" -> completes!
        const askedQuestions: string[] = [];
        kernel.engine.events.subscribe("run.input_request", "test-pi-ask", (raw) => {
          const ev = raw as { questionId?: string; question?: string };
          if (ev.question) askedQuestions.push(ev.question);
          if (ev.questionId) {
            void kernel.orchestrator.respondToInputRequest("channel", ch.id, ev.questionId, "Ship");
          }
        });
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN4_PI_ASK",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);
        expect(askedQuestions.some((q) => q.includes("Proceed deploy?"))).toBe(true);
        const msgs4 = kernel.chat.listMessages("channel", ch.id);
        expect(msgs4.some((m) => m.senderType === "agent" && m.body === "REPLY_PI_4_SHIP")).toBe(
          true,
        );

        // Turn 5: retryable 503 -> real pi auto_retry -> succeeds cleanly with REPLY_PI_5!
        const reqsBeforeTurn5 = captured.length;
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN5_PI_RETRY",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);
        expect(captured.length - reqsBeforeTurn5).toBeGreaterThanOrEqual(2);
        const msgs5 = kernel.chat.listMessages("channel", ch.id);
        expect(msgs5.some((m) => m.senderType === "agent" && m.body === "REPLY_PI_5")).toBe(true);
      } finally {
        await kernel.shutdown();
        mockApi.stop(true);
        rmSync(agentDir, { recursive: true, force: true });
        rmSync(sessionDir, { recursive: true, force: true });
        rmSync(extDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  maybeTest(
    "M2 Batch 2a R1 real pi CLI: prompt_pending cancel prevents model/tool execution, /compact cancel aborts cleanly without writing summary, and pre-prompt /askdemo dialog completes without deadlock",
    async () => {
      const agentDir = mkdtempSync(join(tmpdir(), "agentx-pi-r1-agent-"));
      const sessionDir = mkdtempSync(join(tmpdir(), "agentx-pi-r1-sess-"));
      const extDir = mkdtempSync(join(tmpdir(), "agentx-pi-r1-ext-"));
      const workspaceDir = mkdtempSync(join(tmpdir(), "agentx-pi-r1-ws-"));
      const customExtPath = join(agentDir, "r1-test-ext.ts");

      // Real pi extension covering:
      // 1. Slow input preprocessor (1300ms) for TRYWRITE_AFTER (P0 delay case)
      // 2. Interactive input preprocessor (ctx.ui.select) for TRYWRITE_DIALOG (P0 dialog-cancel case)
      // 3. /askdemo command calling ctx.ui.select BEFORE prompt RPC responds (P1 #2)
      writeFileSync(
        customExtPath,
        `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.on("input", async (event, ctx) => {
    if (event.text === "TRYWRITE_AFTER") {
      await new Promise((r) => setTimeout(r, 1300));
    } else if (event.text === "TRYWRITE_DIALOG" && ctx.hasUI) {
      await ctx.ui.select("Continue?", ["Yes", "No"]);
    }
    return { action: "continue" };
  });
  pi.registerCommand("askdemo", {
    description: "Pre-prompt interactive dialog",
    handler: async (_args, ctx) => {
      await ctx.ui.select("Pick color?", ["Red", "Blue"]);
    },
  });
}
`,
        "utf8",
      );

      const captured: Array<{ rawBody: string; parsed: Record<string, unknown> }> = [];
      let respSeq = 0;

      const mockApi = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const rawBody = await req.text();
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            // ignore
          }
          captured.push({ rawBody, parsed });
          const latestUser = extractLatestUserContent(parsed);

          // If TRYWRITE_AFTER or TRYWRITE_DIALOG ever reaches model, return a write tool call (MUST NEVER HAPPEN!)
          if (latestUser.includes("TRYWRITE_AFTER") || latestUser.includes("TRYWRITE_DIALOG")) {
            respSeq++;
            const sse = buildToolCallSse(
              `c_${respSeq}`,
              "call_write_forbidden",
              "write",
              JSON.stringify({ path: "TRYWRITE_AFTER.txt", content: "LEAKED" }),
              10,
              5,
            );
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }

          // Compaction summarization request: delay 800ms so cancel arrives mid-compaction!
          const isCompactionReq =
            rawBody.includes("conversation") &&
            (rawBody.includes("summariz") ||
              rawBody.includes("compaction") ||
              rawBody.includes("Summary"));
          if (isCompactionReq) {
            await Bun.sleep(800);
            respSeq++;
            const sse = buildChatSse(`c_${respSeq}`, "COMPACTED_SUMMARY_MUST_NOT_EXIST", 30, 10);
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }

          respSeq++;
          const reply = latestUser.includes("AFTER_COMPACT_CANCEL")
            ? "REPLY_AFTER_COMPACT_CANCEL"
            : `TURN_LONG_${respSeq} ${"x".repeat(400)}`;
          const sse = buildChatSse(`c_${respSeq}`, reply, 200, 100);
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          });
        },
      });

      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            localmock: {
              baseUrl: `http://127.0.0.1:${mockApi.port}/v1`,
              api: "openai-completions",
              apiKey: "test-local-key",
              models: [
                { id: "mock-model", name: "Mock Model", contextWindow: 128000, maxTokens: 4096 },
              ],
            },
          },
        }),
        "utf8",
      );
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({
          defaultProvider: "localmock",
          defaultModel: "mock-model",
          compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
        }),
        "utf8",
      );

      const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-real-pi-r1" });
      kernel.engine.register(
        createPiRuntimePlugin({
          command: "pi",
          agentDir,
          sessionDir,
          extensionDir: extDir,
          extraArgs: ["-e", customExtPath],
          noExtensions: true,
          noSkills: true,
          noMcp: true,
          offline: true,
        }),
      );

      try {
        await kernel.start();
        const { org, user } = await kernel.auth.setupAdmin({
          setupToken: "tok-real-pi-r1",
          username: "admin",
          displayName: "Admin",
          password: "password123",
        });
        const ws = kernel.chat.createWorkspace({
          orgId: org.id,
          name: "PiR1WS",
          path: workspaceDir,
          createdBy: user.id,
        });
        const prj = kernel.chat.createProject({
          orgId: org.id,
          name: "PiR1Prj",
          workspaceId: ws.id,
          createdBy: user.id,
        });
        const ch = kernel.chat.createChannel({
          orgId: org.id,
          projectId: prj.id,
          type: "text",
          name: "real-pi-r1",
        });
        const agent = kernel.chat.createAgent({
          orgId: org.id,
          kind: "pi",
          name: "RealPiR1",
          handle: "realpir1",
          model: "",
          configWorkspaceId: ws.id,
          env: { PI_OFFLINE: "1" },
        });
        kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

        // 1. P1 #2: /askdemo command triggers extension_ui_request BEFORE prompt RPC responds -> must surface & complete cleanly!
        let sawAskDemo = false;
        const unsubAsk = kernel.engine.events.subscribe(
          "run.input_request",
          "test-askdemo",
          (raw) => {
            const ev = raw as { questionId?: string; question?: string };
            if (ev.question?.includes("Pick color?") && ev.questionId) {
              sawAskDemo = true;
              expect(kernel.orchestrator.listPendingInputRequests("channel", ch.id)).toHaveLength(
                1,
              );
              void kernel.orchestrator.respondToInputRequest(
                "channel",
                ch.id,
                ev.questionId,
                "Red",
              );
            }
          },
        );
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "/askdemo",
        });
        expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
        unsubAsk();
        expect(sawAskDemo).toBe(true);

        // 2. P0: Cancel during 1300ms input preprocessor (PROMPT_PENDING) -> 0 model calls, 0 file writes, single run.canceled!
        const reqsBeforeP0 = captured.length;
        const p0Terminals: string[] = [];
        const unsubP0 = (["run.completed", "run.canceled", "run.failed"] as const).map((evt) =>
          kernel.engine.events.subscribe(evt, "test-p0", () => {
            p0Terminals.push(evt);
          }),
        );
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TRYWRITE_AFTER",
        });
        await Bun.sleep(200);
        expect(await kernel.orchestrator.cancelRun("channel", ch.id, agent.id)).toBe(1);
        expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
        for (const u of unsubP0) u();
        // Wait past the 1300ms extension delay to prove process was recycled and NEVER executed model/write!
        await Bun.sleep(1_300);
        expect(p0Terminals).toEqual(["run.canceled"]);
        expect(
          captured.slice(reqsBeforeP0).filter((r) => r.rawBody.includes("TRYWRITE_AFTER")),
        ).toHaveLength(0);
        expect(existsSync(join(workspaceDir, "TRYWRITE_AFTER.txt"))).toBe(false);

        // 2b. P0 dialog sub-case: Cancel while input extension is awaiting ctx.ui.select -> 0 model calls, 0 file writes!
        const reqsBeforeP0b = captured.length;
        const p0bTerminals: string[] = [];
        let gotInputDialog!: () => void;
        const waitInputDialog = new Promise<void>((r) => {
          gotInputDialog = r;
        });
        const unsubP0bAsk = kernel.engine.events.subscribe(
          "run.input_request",
          "test-p0b",
          (raw) => {
            if ((raw as { question?: string }).question?.includes("Continue?")) gotInputDialog();
          },
        );
        const unsubP0b = (["run.completed", "run.canceled", "run.failed"] as const).map((evt) =>
          kernel.engine.events.subscribe(evt, "test-p0b", () => {
            p0bTerminals.push(evt);
          }),
        );
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TRYWRITE_DIALOG",
        });
        await waitInputDialog;
        expect(await kernel.orchestrator.cancelRun("channel", ch.id, agent.id)).toBe(1);
        expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
        unsubP0bAsk();
        for (const u of unsubP0b) u();
        await Bun.sleep(200);
        expect(p0bTerminals).toEqual(["run.canceled"]);
        expect(
          captured.slice(reqsBeforeP0b).filter((r) => r.rawBody.includes("TRYWRITE_DIALOG")),
        ).toHaveLength(0);
        expect(existsSync(join(workspaceDir, "TRYWRITE_AFTER.txt"))).toBe(false);

        // 3. P1 #1: Build 2 turns of history, start /compact (800ms delay), cancel mid-compaction -> next turn succeeds with NO compacted summary!
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: `HIST_1 ${"a".repeat(300)}`,
        });
        expect(await kernel.orchestrator.waitForIdle(10_000)).toBe(true);
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: `HIST_2 ${"b".repeat(300)}`,
        });
        expect(await kernel.orchestrator.waitForIdle(10_000)).toBe(true);

        const compactTerminals: string[] = [];
        const unsubCmp = (["run.completed", "run.canceled", "run.failed"] as const).map((evt) =>
          kernel.engine.events.subscribe(evt, "test-cmp", () => {
            compactTerminals.push(evt);
          }),
        );
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "/compact",
        });
        await Bun.sleep(150);
        expect(await kernel.orchestrator.cancelRun("channel", ch.id, agent.id)).toBe(1);
        expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
        for (const u of unsubCmp) u();
        expect(compactTerminals).toEqual(["run.canceled"]);

        // Follow-up turn immediately after canceled /compact MUST succeed cleanly and MUST NOT include canceled summary!
        const reqsBeforeNext = captured.length;
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "AFTER_COMPACT_CANCEL",
        });
        expect(await kernel.orchestrator.waitForIdle(10_000)).toBe(true);
        const nextReqs = captured.slice(reqsBeforeNext);
        expect(nextReqs.some((r) => r.rawBody.includes("COMPACTED_SUMMARY_MUST_NOT_EXIST"))).toBe(
          false,
        );
        expect(
          kernel.chat
            .listMessages("channel", ch.id)
            .some((m) => m.senderType === "agent" && m.body === "REPLY_AFTER_COMPACT_CANCEL"),
        ).toBe(true);
      } finally {
        await kernel.shutdown();
        mockApi.stop(true);
        rmSync(agentDir, { recursive: true, force: true });
        rmSync(sessionDir, { recursive: true, force: true });
        rmSync(extDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
