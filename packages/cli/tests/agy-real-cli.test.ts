import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createAgyRuntimePlugin, encodeAgyProviderSessionId } from "@agentx/plugin-runtime-agy";
import { definePlugin } from "@agentx/plugin-sdk";

function hasAgyBinary(): boolean {
  return Boolean(Bun.which("agy"));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("Real Agy ACP CLI + Kernel Integration (M2 Batch 2b)", () => {
  test.skipIf(!hasAgyBinary())(
    "real agy acp binary initializes cleanly in isolated HOME, surfaces non-stale auth error without retry loop, and shuts down cleanly",
    verifyAgyHandshake,
    25_000,
  );

  async function verifyAgyHandshake() {
    const fakeHome = mkdtempSync(join(tmpdir(), "agentx-agy-home-"));
    const workspaceDir = mkdtempSync(join(tmpdir(), "agentx-agy-ws-"));
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-real-agy" });
    kernel.engine.register(
      createAgyRuntimePlugin({
        extraArgs: ["--disable-telemetry"],
        env: { HOME: fakeHome },
        startupTimeoutMs: 15_000,
        interruptTimeoutMs: 2_000,
      }),
    );

    try {
      await kernel.start();
      const { user, org } = await kernel.auth.setupAdmin({
        setupToken: "tok-real-agy",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "RealAgyWS",
        path: workspaceDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "RealAgyPrj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "real-agy",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "agy",
        name: "RealAgy",
        handle: "realagy",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const failedEvents: Array<{ error?: string }> = [];
      const unsub = kernel.engine.events.subscribe("run.failed", "test-real-agy", (raw) => {
        failedEvents.push(raw as { error?: string });
      });

      // Real `agy acp` succeeds on `initialize`, then returns ACP -32000 Authentication required on `session/new`.
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "hello real agy",
      });
      expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);
      unsub();

      expect(failedEvents).toHaveLength(1);
      expect(failedEvents[0]?.error?.toLowerCase()).toContain("authentication");
    } finally {
      await kernel.shutdown();
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  }

  test("Kernel + Agy ACP integration: stale session recovery, non-stale prompt error preservation, hook control.abort() releases turn lock, YOLO batch cancel declines queued permission, and shutdown kills unresponsive child", async () => {
    const mockScript = join(tmpdir(), `mock-agy-kernel-${Date.now()}.ts`);
    const pidFile = join(tmpdir(), `mock-agy-kernel-pid-${Date.now()}.txt`);
    const logFile = join(tmpdir(), `mock-agy-kernel-log-${Date.now()}.jsonl`);
    const workspaceDir = mkdtempSync(join(tmpdir(), "agentx-agy-k-ws-"));

    await Bun.write(
      mockScript,
      `
import { appendFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const logPath = ${JSON.stringify(logFile)};
function log(o) { appendFileSync(logPath, JSON.stringify(o) + "\\n"); }
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
function sendBatch(arr) { process.stdout.write(arr.map((o) => JSON.stringify(o)).join("\\n") + "\\n"); }

const decoder = new TextDecoder();
let buf = "";
let sid = "";
let activePromptId = null;
let waitingCancelPermId = null;
let sawCancel = false;

function maybeFinishCancel() {
  if (activePromptId !== null && sawCancel && waitingCancelPermId === null && process.env.IGNORE_CANCEL !== "1") {
    const pid = activePromptId;
    activePromptId = null;
    sawCancel = false;
    send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
  }
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const method = msg.method ?? "";
    const reqId = msg.id;
    const params = msg.params ?? {};

    if (!method && reqId !== undefined) {
      log({ kind: "client_resp", id: reqId, result: msg.result });
      // Handle interactive non-cancel response for KERNEL_GENERIC_ID_ALWAYS in mock:
      if (reqId === "perm-kernel-genid" && activePromptId !== null) {
        const pid = activePromptId;
        activePromptId = null;
        waitingCancelPermId = null;
        const out = msg.result?.outcome ?? {};
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "GENID=" + (out.optionId ?? out.outcome) } } } });
        send({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
        continue;
      }
      if (reqId === waitingCancelPermId) {
        waitingCancelPermId = null;
        maybeFinishCancel();
      }
      continue;
    }

    if (method === "initialize") {
      send({ jsonrpc: "2.0", id: reqId, result: { protocolVersion: 1 } });
    } else if (method === "session/new") {
      sid = "agy-fresh-" + process.pid;
      send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid } });
    } else if (method === "session/resume" || method === "session/load") {
      const target = params.sessionId ?? "";
      if (target === "expired-agy-sid") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session not found: expired-agy-sid" } });
      } else if (target === "mixed-auth-preserve-sid") {
        if (method === "session/resume") {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session not found" } });
        } else {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: "Authentication required" } });
        }
      } else if (target === "format-err-sid") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Unknown session format version 2" } });
      } else if (target === "metadata-err-sid") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session metadata not found" } });
      } else if (target === "other-id-err-sid") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session unrelated-sid not found" } });
      } else if (target === "old") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Failed to read session old.2; retry, or load it with session/load" } });
      } else if (target === "mode-omit-kernel-sid") {
        sid = target;
        send({
          jsonrpc: "2.0",
          id: reqId,
          result: {
            sessionId: sid,
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                category: "mode",
                currentValue: "auto",
                options: [
                  { value: "auto", name: "Auto" },
                  { value: "accept-edits", name: "Accept Edits" },
                ],
              },
              {
                id: "model",
                name: "Model",
                category: "model",
                currentValue: "m1",
                options: [{ value: "m1", name: "M1" }],
              },
            ],
          },
        });
      } else {
        sid = target;
        send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid } });
      }
    } else if (method === "session/set_config_option") {
      if (sid === "mode-omit-kernel-sid" && params.configId === "mode") {
        send({
          jsonrpc: "2.0",
          id: reqId,
          result: {
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                currentValue: "m1",
                options: [{ value: "m1", name: "M1" }],
              },
            ],
          },
        });
      } else {
        send({ jsonrpc: "2.0", id: reqId, result: {} });
      }
    } else if (method === "session/close" || method === "session/set_mode" || method === "session/set_model") {
      send({ jsonrpc: "2.0", id: reqId, result: {} });
    } else if (method === "session/cancel") {
      log({ kind: "cancel", sid: params.sessionId });
      sawCancel = true;
      maybeFinishCancel();
    } else if (method === "session/prompt") {
      const text = params.prompt?.[0]?.text ?? "";
      log({ kind: "prompt", text, sid });
      if (text === "MCP_ERR") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "MCP upstream: session not found" } });
      } else if (text === "ASK_HOOK_ABORT") {
        activePromptId = reqId;
        waitingCancelPermId = "perm-hook-abort";
        sawCancel = false;
        send({
          jsonrpc: "2.0",
          id: "perm-hook-abort",
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { title: "HookAbortTool" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
      } else if (text === "YOLO_BATCH_CANCEL") {
        activePromptId = reqId;
        waitingCancelPermId = "perm-yolo-batch";
        sawCancel = false;
        sendBatch([
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b1" } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b2" } } } },
          { jsonrpc: "2.0", id: "perm-yolo-batch", method: "session/request_permission", params: { sessionId: sid, toolCall: { title: "Danger" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } },
        ]);
      } else if (text === "RACE_KERNEL_CANCEL") {
        activePromptId = reqId;
        waitingCancelPermId = "perm-kernel-race";
        sawCancel = false;
        send({
          jsonrpc: "2.0",
          id: "perm-kernel-race",
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { title: "KernelRaceTool" },
            options: [{ optionId: "yes1", name: "Allow", kind: "allow_once" }],
          },
        });
      } else if (text === "KERNEL_GENERIC_ID_ALWAYS") {
        activePromptId = reqId;
        waitingCancelPermId = "perm-kernel-genid";
        sawCancel = false;
        send({
          jsonrpc: "2.0",
          id: "perm-kernel-genid",
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { title: "KernelGenIdAlwaysTool" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_always" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      } else if (text === "SHUTDOWN_HANG") {
        activePromptId = reqId;
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hanging" } } } });
      } else {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK:" + text } } } });
        send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
      }
    }
  }
}
`,
    );

    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-agy-k",
      shutdownDrainTimeoutMs: 150,
    });
    kernel.engine.register(
      createAgyRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 120,
      }),
    );
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-agy-hook-abort",
          name: "Test Agy Hook Abort",
          version: "1.0.0",
          inject: { required: [], optional: [] },
          permissions: ["orchestrator:intercept"],
          contributes: {},
        },
        async setup(ctx) {
          ctx.hooks.use("inputRequest.beforeAsk", (raw, control) => {
            const payload = raw as { request?: { question?: string } };
            if (payload.request?.question?.includes("HookAbortTool")) {
              control.abort("blocked by policy");
            }
            return raw;
          });
        },
      }),
    );

    try {
      await kernel.start();
      const { user, org } = await kernel.auth.setupAdmin({
        setupToken: "tok-agy-k",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "AgyKWS",
        path: workspaceDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "AgyKPrj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "agy-k",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "agy",
        name: "AgyK",
        handle: "agyk",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      // 1. Stale session auto-recovery: seed expired session -> retries ONCE via session/new & persists agyw:*!
      kernel.chat.upsertAgentSession({
        agentId: agent.id,
        conversationType: "channel",
        conversationId: ch.id,
        providerSessionId: encodeAgyProviderSessionId("expired-agy-sid", workspaceDir),
        status: "idle",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "RECOVER_ME",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      expect(
        kernel.chat
          .listMessages("channel", ch.id)
          .some((m) => m.senderType === "agent" && m.body === "OK:RECOVER_ME"),
      ).toBe(true);
      const validSid =
        kernel.chat.getAgentSession(agent.id, "channel", ch.id)?.providerSessionId ?? "";
      expect(validSid.startsWith("agyw:")).toBe(true);

      // 2. Non-stale prompt error ("MCP upstream: session not found") MUST NOT retry or clear validSid!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "MCP_ERR",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      expect(kernel.chat.getAgentSession(agent.id, "channel", ch.id)?.providerSessionId).toBe(
        validSid,
      );

      // 3. Plugin inputRequest.beforeAsk control.abort() releases Turn lock cleanly so next turn succeeds!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "ASK_HOOK_ABORT",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "AFTER_HOOK_ABORT",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      expect(
        kernel.chat
          .listMessages("channel", ch.id)
          .some((m) => m.senderType === "agent" && m.body === "OK:AFTER_HOOK_ABORT"),
      ).toBe(true);

      // 4. YOLO mode same-batch cancel declines queued permission (0 selected), single run.canceled!
      const yoloAgent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "agy",
        name: "AgyYolo",
        handle: "agyyolo",
        configWorkspaceId: ws.id,
      });
      kernel.db.sqlite.run("UPDATE agents SET flags_json = ? WHERE id = ?", [
        JSON.stringify({ yoloMode: true, fastMode: false }),
        yoloAgent.id,
      ]);
      const chYolo = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "agy-yolo",
      });
      kernel.chat.setConversationMembers("channel", chYolo.id, [{ agentId: yoloAgent.id }]);

      const yoloTerminals: string[] = [];
      let canceledYolo = false;
      const unsubYoloDelta = kernel.engine.events.subscribe("run.delta", "test-agy-yolo", (raw) => {
        const p = raw as { conversationId?: string; text?: string };
        if (p.conversationId === chYolo.id && p.text === "b1" && !canceledYolo) {
          canceledYolo = true;
          void kernel.orchestrator.cancelRun("channel", chYolo.id, yoloAgent.id);
        }
      });
      const unsubYoloTerms = (["run.completed", "run.canceled", "run.failed"] as const).map((evt) =>
        kernel.engine.events.subscribe(evt, "test-agy-yolo-t", (raw) => {
          if ((raw as { conversationId?: string }).conversationId === chYolo.id) {
            yoloTerminals.push(evt);
          }
        }),
      );
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chYolo.id,
        senderId: user.id,
        body: "YOLO_BATCH_CANCEL",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      unsubYoloDelta();
      for (const u of unsubYoloTerms) u();
      expect(yoloTerminals).toEqual(["run.canceled"]);

      const logs = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(logs.filter((l) => l.kind === "prompt" && l.text === "MCP_ERR")).toHaveLength(1);
      const yoloPermResp = logs.find((l) => l.id === "perm-yolo-batch");
      expect((yoloPermResp?.result as { outcome?: { outcome?: string } })?.outcome?.outcome).toBe(
        "cancelled",
      );

      // 4b. Kernel-level cancel vs respondToInputRequest("Allow") race -> 0 `selected` after `session/cancel`!
      const raceTerminals: string[] = [];
      const unsubRaceAsk = kernel.engine.events.subscribe(
        "run.input_request",
        "test-agy-race",
        (raw) => {
          const p = raw as { questionId?: string; question?: string };
          if (p.questionId && p.question?.includes("KernelRaceTool")) {
            void Promise.allSettled([
              kernel.orchestrator.cancelRun("channel", ch.id, agent.id),
              kernel.orchestrator.respondToInputRequest("channel", ch.id, p.questionId, "Allow"),
            ]);
          }
        },
      );
      const unsubRaceTerms = (["run.completed", "run.canceled", "run.failed"] as const).map((evt) =>
        kernel.engine.events.subscribe(evt, "test-agy-race-t", (raw) => {
          if ((raw as { conversationId?: string }).conversationId === ch.id) {
            raceTerminals.push(evt);
          }
        }),
      );
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "RACE_KERNEL_CANCEL",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      unsubRaceAsk();
      for (const u of unsubRaceTerms) u();
      expect(raceTerminals).toEqual(["run.canceled"]);
      const logsAfterRace = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const raceResps = logsAfterRace.filter(
        (l) => l.kind === "client_resp" && l.id === "perm-kernel-race",
      );
      expect(raceResps).toHaveLength(1);
      expect((raceResps[0]?.result as { outcome?: { outcome?: string } })?.outcome?.outcome).toBe(
        "cancelled",
      );

      // 4c. Mixed resume/load error (Session not found + Authentication required) preserves persisted session in DB!
      const chMixed = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "agy-mixed",
      });
      kernel.chat.setConversationMembers("channel", chMixed.id, [{ agentId: agent.id }]);
      const mixedSid = encodeAgyProviderSessionId("mixed-auth-preserve-sid", workspaceDir);
      kernel.chat.upsertAgentSession({
        agentId: agent.id,
        conversationType: "channel",
        conversationId: chMixed.id,
        providerSessionId: mixedSid,
        status: "idle",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chMixed.id,
        senderId: user.id,
        body: "SHOULD_PRESERVE_HISTORY",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      expect(kernel.chat.getAgentSession(agent.id, "channel", chMixed.id)?.providerSessionId).toBe(
        mixedSid,
      );

      // 4d. R2/R3 P1 #4 & P2: format / metadata / other-id / dotted old.2 errors MUST preserve persisted session in DB!
      for (const nonStaleRaw of ["format-err-sid", "metadata-err-sid", "other-id-err-sid", "old"]) {
        const chKeep = kernel.chat.createChannel({
          orgId: org.id,
          projectId: prj.id,
          type: "text",
          name: `agy-keep-${nonStaleRaw}`,
        });
        kernel.chat.setConversationMembers("channel", chKeep.id, [{ agentId: agent.id }]);
        const keepSid = encodeAgyProviderSessionId(nonStaleRaw, workspaceDir);
        kernel.chat.upsertAgentSession({
          agentId: agent.id,
          conversationType: "channel",
          conversationId: chKeep.id,
          providerSessionId: keepSid,
          status: "idle",
        });
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: chKeep.id,
          senderId: user.id,
          body: "KEEP_HISTORY",
        });
        expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
        expect(kernel.chat.getAgentSession(agent.id, "channel", chKeep.id)?.providerSessionId).toBe(
          keepSid,
        );
      }

      // 4e. R2 P1 #3: Resumed auto session whose mode switch omits `mode` fails closed BEFORE session/prompt!
      const chOmit = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "agy-mode-omit",
      });
      kernel.chat.setConversationMembers("channel", chOmit.id, [{ agentId: agent.id }]);
      kernel.chat.upsertAgentSession({
        agentId: agent.id,
        conversationType: "channel",
        conversationId: chOmit.id,
        providerSessionId: encodeAgyProviderSessionId("mode-omit-kernel-sid", workspaceDir),
        status: "idle",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chOmit.id,
        senderId: user.id,
        body: "MUST_NOT_RUN_KERNEL_OMIT",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      const logsAfterOmit = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(
        logsAfterOmit.some((l) => l.kind === "prompt" && l.text === "MUST_NOT_RUN_KERNEL_OMIT"),
      ).toBe(false);

      // 4f. R3 P1: Clicking button label "Allow" when optionId="allow" has kind="allow_always" MUST send cancelled!
      const unsubGenIdAsk = kernel.engine.events.subscribe(
        "run.input_request",
        "test-agy-genid",
        (raw) => {
          const p = raw as {
            questionId?: string;
            question?: string;
            options?: Array<{ label: string }>;
          };
          if (p.questionId && p.question?.includes("KernelGenIdAlwaysTool")) {
            const firstLabel = p.options?.[0]?.label ?? "Allow";
            void kernel.orchestrator.respondToInputRequest(
              "channel",
              ch.id,
              p.questionId,
              firstLabel,
            );
          }
        },
      );
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "KERNEL_GENERIC_ID_ALWAYS",
      });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      unsubGenIdAsk();
      expect(
        kernel.chat
          .listMessages("channel", ch.id)
          .some((m) => m.senderType === "agent" && m.body === "GENID=cancelled"),
      ).toBe(true);

      // 5. kernel.shutdown() force-kills unresponsive agy child immediately -> child dead, activeRuns=[], single run.canceled!
      const hangAgent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "agy",
        name: "AgyHang",
        handle: "agyhang",
        configWorkspaceId: ws.id,
        env: { IGNORE_CANCEL: "1" },
      });
      const chHang = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "agy-hang",
      });
      kernel.chat.setConversationMembers("channel", chHang.id, [{ agentId: hangAgent.id }]);

      const hangTerminals: string[] = [];
      let gotHangDelta!: () => void;
      const waitHangDelta = new Promise<void>((r) => {
        gotHangDelta = r;
      });
      const unsubHangDelta = kernel.engine.events.subscribe("run.delta", "test-agy-hang", (raw) => {
        if ((raw as { conversationId?: string }).conversationId === chHang.id) gotHangDelta();
      });
      const unsubHangTerms = (["run.completed", "run.canceled", "run.failed"] as const).map((evt) =>
        kernel.engine.events.subscribe(evt, "test-agy-hang-t", (raw) => {
          if ((raw as { conversationId?: string }).conversationId === chHang.id) {
            hangTerminals.push(evt);
          }
        }),
      );
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chHang.id,
        senderId: user.id,
        body: "SHUTDOWN_HANG",
      });
      await waitHangDelta;
      const childPid = Number((await Bun.file(pidFile).text()).trim());
      expect(isPidAlive(childPid)).toBe(true);

      await kernel.shutdown();
      unsubHangDelta();
      for (const u of unsubHangTerms) u();
      expect(isPidAlive(childPid)).toBe(false);
      expect(kernel.orchestrator.listActiveRuns("channel", chHang.id)).toEqual([]);
      expect(hangTerminals).toEqual(["run.canceled"]);
    } finally {
      await kernel.shutdown();
      rmSync(workspaceDir, { recursive: true, force: true });
      for (const f of [mockScript, pidFile, logFile]) {
        try {
          unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  });
});
