import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createCodexRuntimePlugin } from "@agentx/plugin-runtime-codex";

function hasCodexBinary(): boolean {
  return Boolean(Bun.which("codex"));
}

function buildResponsesSse(id: string, text: string, inputTokens: number, outputTokens: number) {
  const events = [
    { type: "response.created", response: { id, status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    },
    {
      type: "response.output_text.delta",
      item_id: `msg_${id}`,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: "response.output_text.done",
      item_id: `msg_${id}`,
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text }],
      },
    },
    {
      type: "response.completed",
      response: {
        id,
        status: "completed",
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ];
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

function buildToolCallResponsesSse(
  id: string,
  callId: string,
  toolName: string,
  argsJson: string,
  inputTokens: number,
  outputTokens: number,
) {
  const item = {
    id: `fc_${id}`,
    type: "function_call",
    call_id: callId,
    name: toolName,
    arguments: argsJson,
    status: "completed",
  };
  const events = [
    { type: "response.created", response: { id, status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress" },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id,
        status: "completed",
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ];
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

function extractLatestUserText(parsed: Record<string, unknown>): string {
  const input = parsed.input;
  if (!Array.isArray(input)) return "";
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i] as Record<string, unknown> | undefined;
    if (item?.type !== "message" || item?.role !== "user") continue;
    const content = item.content;
    if (!Array.isArray(content)) continue;
    const texts: string[] = [];
    for (const part of content) {
      const p = part as Record<string, unknown> | undefined;
      if (typeof p?.text === "string") texts.push(p.text);
    }
    if (texts.length > 0) return texts.join("\n");
  }
  return "";
}

function buildPartialDropSse(id: string, partialText: string) {
  const events = [
    { type: "response.created", response: { id, status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    },
    {
      type: "response.output_text.delta",
      item_id: `msg_${id}`,
      output_index: 0,
      content_index: 0,
      delta: partialText,
    },
  ];
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

describe("Real Codex CLI app-server + Local Mock Responses API (M2 Batch 1)", () => {
  const maybeTest = hasCodexBinary() ? test : test.skip;

  maybeTest(
    "verifies default model persistence, thread/tokenUsage/updated, willRetry stream recovery, thread/resume across plugin reload, and non-stale error handling against real codex binary",
    async () => {
      const codexHome = mkdtempSync(join(tmpdir(), "agentx-codex-home-"));
      const workspaceDir = mkdtempSync(join(tmpdir(), "agentx-codex-ws-"));

      interface CapturedReq {
        model: unknown;
        rawBody: string;
      }
      const captured: CapturedReq[] = [];
      let dropOnceForRetry = true;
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
          captured.push({ model: parsed.model, rawBody });

          // Reject empty model explicitly to catch P1 #3!
          if (typeof parsed.model !== "string" || parsed.model.trim() === "") {
            return new Response(
              JSON.stringify({
                error: { message: "model must not be empty", type: "invalid_request_error" },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }

          const latestUser = extractLatestUserText(parsed);

          // Simulate MCP/upstream error containing "thread not found" on Turn 4 (P1 #2)
          if (latestUser.includes("TRIGGER_NON_STALE_ERR")) {
            return new Response(
              JSON.stringify({
                error: { message: "MCP upstream: thread not found", type: "invalid_request_error" },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }

          // Simulate mid-stream disconnect AFTER partial text delta on first attempt of Turn 2 (P1 #1)
          if (latestUser.includes("TURN2_RETRY") && dropOnceForRetry) {
            dropOnceForRetry = false;
            const incomplete = buildPartialDropSse("resp_drop", "PARTIAL_TO_DISCARD");
            return new Response(incomplete, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }

          // Simulate a 2-call turn (tool call = 12 tokens -> final reply = 47 tokens, total = 59)
          if (latestUser.includes("TURN5_MULTI_CALL") && !rawBody.includes("call_multi_1")) {
            respSeq++;
            const tools = Array.isArray(parsed.tools)
              ? (parsed.tools as Array<{ name?: string }>)
              : [];
            const hasExecCommand = tools.some((t) => t.name === "exec_command");
            const toolName = hasExecCommand ? "exec_command" : "shell_command";
            const argsJson = hasExecCommand
              ? JSON.stringify({ cmd: "echo ok" })
              : JSON.stringify({ command: "echo ok" });
            const sse = buildToolCallResponsesSse(
              `resp_${respSeq}`,
              "call_multi_1",
              toolName,
              argsJson,
              10,
              2,
            );
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
            });
          }

          respSeq++;
          const replyText = latestUser.includes("TURN5_MULTI_CALL")
            ? "REPLY_TURN5_MULTI"
            : latestUser.includes("TURN3_RELOADED")
              ? "REPLY_TURN3"
              : latestUser.includes("TURN2_RETRY")
                ? "REPLY_TURN2"
                : "REPLY_TURN1";
          const sse = buildResponsesSse(`resp_${respSeq}`, replyText, 42, 5);
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          });
        },
      });

      writeFileSync(
        join(codexHome, "config.toml"),
        [
          'model = "gpt-5.4"',
          'model_provider = "localmock"',
          "",
          "[model_providers.localmock]",
          'name = "Local Mock"',
          `base_url = "http://127.0.0.1:${mockApi.port}/v1"`,
          'wire_api = "responses"',
          'env_key = "OPENAI_API_KEY"',
          "",
        ].join("\n"),
        "utf8",
      );

      const kernel = createKernel({
        dbPath: ":memory:",
        setupToken: "tok-real-codex",
      });
      kernel.engine.register(createCodexRuntimePlugin({ command: "codex" }));

      try {
        await kernel.start();
        const { org, user } = await kernel.auth.setupAdmin({
          setupToken: "tok-real-codex",
          username: "admin",
          displayName: "Admin",
          password: "password123",
        });
        const ws = kernel.chat.createWorkspace({
          orgId: org.id,
          name: "CodexWS",
          path: workspaceDir,
          createdBy: user.id,
        });
        const prj = kernel.chat.createProject({
          orgId: org.id,
          name: "CodexPrj",
          workspaceId: ws.id,
          createdBy: user.id,
        });
        const ch = kernel.chat.createChannel({
          orgId: org.id,
          projectId: prj.id,
          type: "text",
          name: "real-codex",
        });
        // Leave model EMPTY to reproduce P1 #3 (default model from config.toml = "gpt-5.4")
        // Set unique appended systemPrompt to verify single injection (P2 #2)
        const agent = kernel.chat.createAgent({
          orgId: org.id,
          kind: "codex",
          name: "RealCodex",
          handle: "realcodex",
          model: "",
          systemPrompt: "UNIQUE_PROMPT_MARKER_R2",
          systemPromptMode: "append",
          configWorkspaceId: ws.id,
          env: {
            CODEX_HOME: codexHome,
            OPENAI_API_KEY: "test-local-key",
          },
        });
        kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

        // Turn 1: creates thread with default model "gpt-5.4" and persists tokenUsage from thread/tokenUsage/updated
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN1_HELLO_HISTORY_MARKER",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);

        const sess1 = kernel.chat.getAgentSession(agent.id, "channel", ch.id);
        expect(sess1?.providerSessionId).toBeTruthy();
        const threadId1 = sess1?.providerSessionId ?? "";
        expect(threadId1.startsWith("codex:")).toBe(false);

        const msgs1 = kernel.chat.listMessages("channel", ch.id);
        const reply1 = msgs1.find(
          (m) => m.senderType === "agent" && m.body.includes("REPLY_TURN1"),
        );
        expect(reply1?.body).toBe("REPLY_TURN1");
        const usage1 = reply1?.metadata.usage as
          | { inputTokens?: number; outputTokens?: number; totalTokens?: number }
          | undefined;
        expect(usage1?.inputTokens).toBe(42);
        expect(usage1?.outputTokens).toBe(5);
        expect(usage1?.totalTokens).toBe(47);
        // Appended systemPrompt must appear ONCE (not duplicated across thread + collaborationMode)
        const turn1Req = captured[captured.length - 1];
        expect((turn1Req?.rawBody.match(/UNIQUE_PROMPT_MARKER_R2/g) ?? []).length).toBe(1);

        // Reload codex runtime plugin BEFORE Turn 2 -> brand-new app-server process must resume threadId1,
        // preserve Turn 1 history, recover from mid-stream disconnect AFTER PARTIAL_TO_DISCARD, AND NOT double-count Turn 1 tokens!
        await kernel.engine.reloadPlugin("@agentx/plugin-runtime-codex");

        // Turn 2 (first turn after plugin reload + thread/resume): emits PARTIAL_TO_DISCARD then drops SSE stream -> real Codex sends willRetry: true -> retries and succeeds with EXACT "REPLY_TURN2" and exact 47 tokens (NOT 94)!
        const reqCountBeforeTurn2 = captured.length;
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN2_RETRY",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);
        // Confirm real Codex retried the dropped stream (2 HTTP requests for Turn 2) and succeeded cleanly
        const turn2Reqs = captured.slice(reqCountBeforeTurn2);
        expect(turn2Reqs.length).toBeGreaterThanOrEqual(2);
        expect(turn2Reqs.some((r) => r.rawBody.includes("TURN1_HELLO_HISTORY_MARKER"))).toBe(true);
        const sess2 = kernel.chat.getAgentSession(agent.id, "channel", ch.id);
        expect(sess2?.providerSessionId).toBe(threadId1);
        const msgs2 = kernel.chat.listMessages("channel", ch.id);
        const reply2 = msgs2.find(
          (m) => m.senderType === "agent" && m.body.includes("REPLY_TURN2"),
        );
        expect(reply2?.body).toBe("REPLY_TURN2");
        const usage2 = reply2?.metadata.usage as
          | { inputTokens?: number; outputTokens?: number; totalTokens?: number }
          | undefined;
        expect(usage2?.inputTokens).toBe(42);
        expect(usage2?.outputTokens).toBe(5);
        expect(usage2?.totalTokens).toBe(47);
        const turn2Req = captured[captured.length - 1];
        expect((turn2Req?.rawBody.match(/UNIQUE_PROMPT_MARKER_R2/g) ?? []).length).toBe(1);

        // Turn 3 (same resumed process): verifies subsequent turn preserves threadId1, history, single prompt, and 47 tokens!
        const reqCountBeforeTurn3 = captured.length;
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN3_RELOADED",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);

        const sess3 = kernel.chat.getAgentSession(agent.id, "channel", ch.id);
        expect(sess3?.providerSessionId).toBe(threadId1);
        const turn3Reqs = captured.slice(reqCountBeforeTurn3);
        expect(turn3Reqs.length).toBeGreaterThanOrEqual(1);
        expect(turn3Reqs.some((r) => r.rawBody.includes("TURN1_HELLO_HISTORY_MARKER"))).toBe(true);
        expect((turn3Reqs[0]?.rawBody.match(/UNIQUE_PROMPT_MARKER_R2/g) ?? []).length).toBe(1);
        expect(captured.every((r) => r.model === "gpt-5.4")).toBe(true);
        const msgs3 = kernel.chat.listMessages("channel", ch.id);
        const reply3 = msgs3.find((m) => m.senderType === "agent" && m.body === "REPLY_TURN3");
        const usage3 = reply3?.metadata.usage as
          | { inputTokens?: number; outputTokens?: number; totalTokens?: number }
          | undefined;
        expect(usage3?.totalTokens).toBe(47);

        // Turn 4: HTTP 400 error containing "thread not found" MUST NOT retry or wipe valid threadId1!
        const reqCountBeforeTurn4 = captured.length;
        const turn4Terminals: string[] = [];
        for (const evt of ["run.completed", "run.failed", "run.canceled"] as const) {
          kernel.engine.events.subscribe(evt, "test-t4", () => {
            turn4Terminals.push(evt);
          });
        }
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TRIGGER_NON_STALE_ERR",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);

        expect(turn4Terminals).toEqual(["run.failed"]);
        const turn4Reqs = captured
          .slice(reqCountBeforeTurn4)
          .filter((r) => r.rawBody.includes("TRIGGER_NON_STALE_ERR"));
        expect(turn4Reqs).toHaveLength(1);
        expect(kernel.chat.getAgentSession(agent.id, "channel", ch.id)?.providerSessionId).toBe(
          threadId1,
        );

        // Turn 5: Multi-call tool turn (call 1 = 12 tokens, call 2 = 47 tokens) -> persisted turn delta = 59, context(last) = 47!
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "TURN5_MULTI_CALL",
        });
        expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);
        const msgs5 = kernel.chat.listMessages("channel", ch.id);
        const reply5 = msgs5.find(
          (m) => m.senderType === "agent" && m.body === "REPLY_TURN5_MULTI",
        );
        expect(reply5).toBeDefined();
        const usage5 = reply5?.metadata.usage as
          | {
              inputTokens?: number;
              outputTokens?: number;
              totalTokens?: number;
              context?: { totalTokens?: number };
            }
          | undefined;
        expect(usage5?.inputTokens).toBe(52);
        expect(usage5?.outputTokens).toBe(7);
        expect(usage5?.totalTokens).toBe(59);
        expect(usage5?.context?.totalTokens).toBe(47);
      } finally {
        await kernel.shutdown();
        mockApi.stop(true);
        rmSync(codexHome, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
