import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createClaudeRuntimePlugin } from "../../../plugins/runtime-claude/src/index.ts";

function writeMockClaudeBgScript(dir: string, logFile: string): string {
  const scriptPath = join(dir, "mock-claude-bg.mjs");
  const source = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import * as readline from "node:readline";

const logFile = ${JSON.stringify(logFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = "claude-bg-sess-" + process.pid;
let bgTimer = null;
let interruptMode = "normal";

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function log(entry) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}

rl.on("line", (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "control_response") {
    log({ kind: "control_response", response: msg.response });
    return;
  }
  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    log({ kind: "interrupt", request_id: msg.request_id });
    if (bgTimer) {
      clearTimeout(bgTimer);
      bgTimer = null;
    }
    const mode = interruptMode;
    interruptMode = "normal";
    if (mode === "trailing_result") {
      const batch = [
        JSON.stringify({
          type: "control_response",
          response: { subtype: "success", request_id: msg.request_id },
        }),
        JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["interrupted"],
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "BG_TRAIL_2",
          session_id: sid,
        }),
        JSON.stringify({
          type: "control_request",
          request_id: "idle_ask_after_cancel",
          request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [] } },
        }),
      ].join("\\n") + "\\n";
      process.stdout.write(batch);
      return;
    }
    if (mode === "trailing_stream") {
      const batch = [
        JSON.stringify({
          type: "control_response",
          response: { subtype: "success", request_id: msg.request_id },
        }),
        JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["interrupted"],
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_TRAIL_UNFINISHED" }] },
        }),
      ].join("\\n") + "\\n";
      process.stdout.write(batch);
      bgTimer = setTimeout(() => {
        emit({
          type: "result",
          subtype: "success",
          result: "BG_TRAIL_UNFINISHED",
          session_id: sid,
        });
      }, 200);
      return;
    }
    emit({
      type: "control_response",
      response: { subtype: "success", request_id: msg.request_id },
    });
    emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["interrupted"] });
    return;
  }
  if (msg.type !== "user") return;
  const text = String(msg.message?.content ?? "");
  log({ kind: "user", text });

  emit({ type: "system", subtype: "init", session_id: sid });

  if (text.includes("LAUNCH_BG_REPLY")) {
    emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "Launched background job." }] },
    });
    emit({ type: "result", subtype: "success", result: "Launched background job.", session_id: sid });

    // After foreground turn ends, emit an idle background control_request (tool allow + AskUserQuestion deny)
    // followed by an unprompted background wakeup turn!
    setTimeout(() => {
      emit({
        type: "control_request",
        request_id: "idle_bash_1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } },
      });
      emit({
        type: "control_request",
        request_id: "idle_ask_2",
        request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [] } },
      });
    }, 30);

    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "Background command finished: OK" }] },
      });
      emit({
        type: "result",
        subtype: "success",
        result: "Background command finished: OK",
        session_id: sid,
      });
    }, 90);
    return;
  }

  if (text.includes("LAUNCH_BG_CANCEL")) {
    emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "Launched long background job." }] },
    });
    emit({ type: "result", subtype: "success", result: "Launched long background job.", session_id: sid });

    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_STREAMING_START" }] },
      });
      bgTimer = setTimeout(() => {
        emit({
          type: "result",
          subtype: "success",
          result: "BG_SHOULD_NOT_COMPLETE",
          session_id: sid,
        });
      }, 4000);
    }, 40);
    return;
  }

  if (text.includes("LAUNCH_BG_UNRESPONSIVE")) {
    emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "Launched unresponsive bg." }] },
    });
    emit({ type: "result", subtype: "success", result: "Launched unresponsive bg.", session_id: sid });

    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_HANG_START" }] },
      });
      // Intentionally ignore interrupts until killed by recycle/shutdown!
      rl.removeAllListeners("line");
      bgTimer = setTimeout(() => {
        emit({
          type: "result",
          subtype: "success",
          result: "BG_HANG_SHOULD_NOT_LEAK",
          session_id: sid,
        });
      }, 8000);
    }, 40);
    return;
  }

  if (text.includes("LAUNCH_BG_DECLINED")) {
    emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "Launched declined bg." }] },
    });
    emit({ type: "result", subtype: "success", result: "Launched declined bg.", session_id: sid });

    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_DECLINED_DIRTY_START" }] },
      });
      bgTimer = setTimeout(() => {
        emit({
          type: "result",
          subtype: "success",
          result: "BG_DECLINED_STALE_RESULT",
          session_id: sid,
        });
      }, 150);
    }, 30);
    return;
  }

  if (text.includes("BATCH_FG_AND_BG")) {
    // P1 #1 Scenario A: FG result + complete BG1 in a SINGLE stdout.write batch!
    const batch = [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "FG:combined" }] },
      }),
      JSON.stringify({ type: "result", subtype: "success", result: "FG:combined", session_id: sid }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG1_BATCH" }] },
      }),
      JSON.stringify({ type: "result", subtype: "success", result: "BG1_BATCH", session_id: sid }),
    ].join("\\n") + "\\n";
    process.stdout.write(batch);
    return;
  }

  if (text.includes("BATCH_TWO_BG")) {
    // P1 #1 Scenario B: FG finishes, then BG1 + BG2 arrive in a SINGLE stdout.write batch!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:two_bg" }] } });
    emit({ type: "result", subtype: "success", result: "FG:two_bg", session_id: sid });
    setTimeout(() => {
      const batch = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_SEQ_1" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_SEQ_1", session_id: sid }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_SEQ_2" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_SEQ_2", session_id: sid }),
      ].join("\\n") + "\\n";
      process.stdout.write(batch);
    }, 30);
    return;
  }

  if (text.includes("BATCH_RESULT_ONLY_AND_BG2")) {
    // R2 P1 #1: First BG turn contains ONLY a result line, followed in the SAME stdout.write by BG2!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:res_only" }] } });
    emit({ type: "result", subtype: "success", result: "FG:res_only", session_id: sid });
    setTimeout(() => {
      const batch = [
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "BG_RES_ONLY_1",
          session_id: sid,
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_AFTER_RES_ONLY_2" }] },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "BG_AFTER_RES_ONLY_2",
          session_id: sid,
        }),
      ].join("\\n") + "\\n";
      process.stdout.write(batch);
    }, 30);
    return;
  }

  if (text.includes("BATCH_FG_AND_ASK")) {
    // P1 #1 Scenario C: FG result + idle AskUserQuestion control_request in a SINGLE stdout.write!
    const batch = [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "FG:with_ask" }] },
      }),
      JSON.stringify({ type: "result", subtype: "success", result: "FG:with_ask", session_id: sid }),
      JSON.stringify({
        type: "control_request",
        request_id: "batch_idle_ask_1",
        request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [] } },
      }),
    ].join("\\n") + "\\n";
    process.stdout.write(batch);
    return;
  }

  if (text.includes("PREP_DEADLOCK_STREAMING")) {
    // P1 #2: FG finishes, then at 80ms an UNFINISHED BG turn wakes up while NEXT is preparing!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:armed" }] } });
    emit({ type: "result", subtype: "success", result: "FG:armed", session_id: sid });
    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_RACE_STREAMING" }] },
      });
      bgTimer = setTimeout(() => {
        emit({ type: "result", subtype: "success", result: "BG_RACE_DONE", session_id: sid });
      }, 4000);
    }, 80);
    return;
  }

  if (text.includes("PREP_DEADLOCK_COMPLETE")) {
    // P1 #2 (completed BG variant): FG finishes, then at 80ms a COMPLETE BG turn wakes up while NEXT is preparing!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:armed_complete" }] } });
    emit({ type: "result", subtype: "success", result: "FG:armed_complete", session_id: sid });
    setTimeout(() => {
      const batch = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_RACE_COMPLETE" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_RACE_COMPLETE", session_id: sid }),
      ].join("\\n") + "\\n";
      process.stdout.write(batch);
    }, 80);
    return;
  }

  if (text.includes("SEPARATE_TWO_BG")) {
    // P1 #3: Two separate-timer BG wakeups (BG1 at 30ms, BG2 at 110ms during BG1's slow run.completed!)
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:sep_bg" }] } });
    emit({ type: "result", subtype: "success", result: "FG:sep_bg", session_id: sid });
    setTimeout(() => {
      emit({ type: "assistant", message: { content: [{ type: "text", text: "SEP_BG_1" }] } });
      emit({ type: "result", subtype: "success", result: "SEP_BG_1", session_id: sid });
    }, 30);
    setTimeout(() => {
      emit({ type: "assistant", message: { content: [{ type: "text", text: "SEP_BG_2" }] } });
      emit({ type: "result", subtype: "success", result: "SEP_BG_2", session_id: sid });
    }, 110);
    return;
  }

  if (text.includes("BATCH_COMPLETE_AND_STREAMING")) {
    // R3 P1: Complete BG1 + unfinished streaming BG2 arrive in a SINGLE stdout.write, BG2 result 60ms later!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:mix_batch" }] } });
    emit({ type: "result", subtype: "success", result: "FG:mix_batch", session_id: sid });
    setTimeout(() => {
      const batch = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_MIX_1" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_MIX_1", session_id: sid }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_MIX_2_STREAM" }] },
        }),
      ].join("\\n") + "\\n";
      process.stdout.write(batch);
      bgTimer = setTimeout(() => {
        emit({
          type: "result",
          subtype: "success",
          result: "BG_MIX_2_STREAM",
          session_id: sid,
        });
      }, 60);
    }, 30);
    return;
  }

  if (text.includes("BATCH_TWO_STALE_FOR_REMOVAL")) {
    // R3 P2a: FG finishes, then BG_STALE_1 + BG_STALE_2 arrive in a single batch while FG run.completed sleeps!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:stale_rm" }] } });
    emit({ type: "result", subtype: "success", result: "FG:stale_rm", session_id: sid });
    setTimeout(() => {
      const batch = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_STALE_1" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_STALE_1", session_id: sid }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_STALE_2" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_STALE_2", session_id: sid }),
      ].join("\\n") + "\\n";
      process.stdout.write(batch);
    }, 30);
    return;
  }

  if (text.includes("PREP_THREE_BG")) {
    // R4 P1 #1a: FG finishes, then at 80ms result BG1 + assistant BG2, at 110ms result BG2 + idle ask + result BG3!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:armed_three_bg" }] } });
    emit({ type: "result", subtype: "success", result: "FG:armed_three_bg", session_id: sid });
    setTimeout(() => {
      const b1 = [
        JSON.stringify({ type: "result", subtype: "success", result: "BG_PREP_1", session_id: sid }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_PREP_2" }] },
        }),
      ].join("\\n") + "\\n";
      process.stdout.write(b1);
    }, 80);
    setTimeout(() => {
      const b2 = [
        JSON.stringify({ type: "result", subtype: "success", result: "BG_PREP_2", session_id: sid }),
        JSON.stringify({
          type: "control_request",
          request_id: "idle_ask_between_prep_bg",
          request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [] } },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_PREP_3", session_id: sid }),
      ].join("\\n") + "\\n";
      process.stdout.write(b2);
    }, 110);
    return;
  }

  if (text.includes("PREP_TWO_COMPLETE_AND_STREAMING")) {
    // R4 P1 #1b: At 80ms result BG1 + assistant BG2; at 110ms result BG2 + unfinished assistant BG3!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:armed_two_plus_stream" }] } });
    emit({ type: "result", subtype: "success", result: "FG:armed_two_plus_stream", session_id: sid });
    setTimeout(() => {
      const b1 = [
        JSON.stringify({ type: "result", subtype: "success", result: "BG_MIX_PREP_1", session_id: sid }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_MIX_PREP_2" }] },
        }),
      ].join("\\n") + "\\n";
      process.stdout.write(b1);
    }, 80);
    setTimeout(() => {
      const b2 = [
        JSON.stringify({ type: "result", subtype: "success", result: "BG_MIX_PREP_2", session_id: sid }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_MIX_PREP_3_UNFINISHED" }] },
        }),
      ].join("\\n") + "\\n";
      process.stdout.write(b2);
      bgTimer = setTimeout(() => {
        emit({ type: "result", subtype: "success", result: "BG_MIX_PREP_3_UNFINISHED", session_id: sid });
      }, 3000);
    }, 110);
    return;
  }

  if (text.includes("TRAIL_RES_ON_CANCEL")) {
    // R4 P1 #2a: Streaming BG1; when interrupted, emits interrupted result + trailing result BG2 + idle ask in one write!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:trail_res" }] } });
    emit({ type: "result", subtype: "success", result: "FG:trail_res", session_id: sid });
    interruptMode = "trailing_result";
    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_CANCEL_TRAIL_START" }] },
      });
      bgTimer = setTimeout(() => {
        emit({ type: "result", subtype: "success", result: "BG_SHOULD_BE_CANCELED", session_id: sid });
      }, 4000);
    }, 40);
    return;
  }

  if (text.includes("TRAIL_STREAM_ON_CANCEL")) {
    // R4 P1 #2b: Streaming BG1; when interrupted, emits interrupted result + unfinished assistant BG2 in one write!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:trail_stream" }] } });
    emit({ type: "result", subtype: "success", result: "FG:trail_stream", session_id: sid });
    interruptMode = "trailing_stream";
    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_CANCEL_STREAM_START" }] },
      });
      bgTimer = setTimeout(() => {
        emit({ type: "result", subtype: "success", result: "BG_SHOULD_BE_CANCELED", session_id: sid });
      }, 4000);
    }, 40);
    return;
  }

  if (text.includes("BATCH_TWO_STALE_FOR_CANCEL")) {
    // R3 P2b: FG finishes, then BG_CANCEL_1 + BG_CANCEL_2 arrive in a single batch while FG run.completed sleeps!
    emit({ type: "assistant", message: { content: [{ type: "text", text: "FG:stale_cancel" }] } });
    emit({ type: "result", subtype: "success", result: "FG:stale_cancel", session_id: sid });
    setTimeout(() => {
      const batch = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_CANCEL_1" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_CANCEL_1", session_id: sid }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "BG_CANCEL_2" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "BG_CANCEL_2", session_id: sid }),
      ].join("\\n") + "\\n";
      process.stdout.write(batch);
    }, 30);
    return;
  }

  emit({
    type: "assistant",
    message: { content: [{ type: "text", text: "FG_ECHO:" + text }] },
  });
  emit({ type: "result", subtype: "success", result: "FG_ECHO:" + text, session_id: sid });
});
`;
  writeFileSync(scriptPath, source, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("M2 Batch 3c: Kernel + Claude persistent Background Turns integration (TDD)", () => {
  test("Claude runtime answers idle control_requests, adopts autonomous wakeup turn on same PID, cancels mid-background-turn cleanly, and keeps subsequent foreground turns isolated", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bg-"));
    const logFile = join(tmpDir, "claude-bg.log");
    const mockCmd = writeMockClaudeBgScript(tmpDir, logFile);
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-cbg" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 500,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbg",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: tmpDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "claude-bg",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeBG",
        handle: "claudebg",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const bgReplyReceived = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for Claude background turn reply")),
          3_000,
        );
        const unsub = kernel.engine.events.subscribe("message.created", "test-cbg", (raw) => {
          const msg = (raw as { message?: { body?: string; replyToId?: string | null } }).message;
          if (msg?.body === "Background command finished: OK") {
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });

      // 1. Trigger foreground turn that launches idle control_requests + autonomous background wakeup
      const send1 = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: "LAUNCH_BG_REPLY" }),
        },
      );
      expect(send1.status).toBe(201);

      await bgReplyReceived;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const msgsAfterBg = kernel.chat.listMessages("channel", ch.id);
      const bgMsg = msgsAfterBg.find((m) => m.body === "Background command finished: OK");
      expect(bgMsg).toBeDefined();
      expect(bgMsg?.senderType).toBe("agent");
      expect(bgMsg?.replyToId).toBeNull();
      expect((bgMsg?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );

      // Verify idle control_requests were answered properly (Bash -> allow, AskUserQuestion -> deny)
      const logEntries = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as {
              pid: number;
              kind: string;
              response?: { request_id?: string; response?: { behavior?: string } };
            },
        );
      const bashResp = logEntries.find(
        (e) => e.kind === "control_response" && e.response?.request_id === "idle_bash_1",
      );
      const askResp = logEntries.find(
        (e) => e.kind === "control_response" && e.response?.request_id === "idle_ask_2",
      );
      expect(bashResp?.response?.response?.behavior).toBe("allow");
      expect(askResp?.response?.response?.behavior).toBe("deny");

      // 2. Cancel an autonomous background turn mid-stream and verify subsequent foreground turn works cleanly on same PID!
      const bgStreaming = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for BG_STREAMING_START")),
          3_000,
        );
        const unsub = kernel.engine.events.subscribe("run.delta", "test-cbg-delta", (raw) => {
          const text = (raw as { text?: string }).text ?? "";
          if (text.includes("BG_STREAMING_START")) {
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });

      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_CANCEL" }),
      });
      await bgStreaming;

      const cancelRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ agentId: agent.id }),
        },
      );
      expect(cancelRes.status).toBe(200);
      expect(((await cancelRes.json()) as { canceled: number }).canceled).toBe(1);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // Next foreground turn must run cleanly without any stale background output leaking in!
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "AFTER_BG_CANCEL" }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const finalMsgs = kernel.chat.listMessages("channel", ch.id);
      expect(finalMsgs.some((m) => m.body === "FG_ECHO:AFTER_BG_CANCEL")).toBe(true);
      expect(finalMsgs.some((m) => m.body.includes("BG_SHOULD_NOT_COMPLETE"))).toBe(false);

      // Same persistent PID reused across foreground + background + post-cancel foreground!
      const userPids = new Set(
        readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { pid: number; kind: string })
          .filter((e) => e.kind === "user")
          .map((e) => e.pid),
      );
      expect(userPids.size).toBe(1);
    } finally {
      await kernel.shutdown();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("recycles unresponsive Claude background turn on cancel, rebinds after plugin reload, recycles declined unfinished turns, and shuts down cleanly mid-background-turn", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bg-edge-"));
    const logFile = join(tmpDir, "claude-bg-edge.log");
    const mockCmd = writeMockClaudeBgScript(tmpDir, logFile);
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-cbg2" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 120,
        backgroundTurnClaimTimeoutMs: 120,
      }),
    );

    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbg2",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: tmpDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "claude-bg-edge",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeEdge",
        handle: "claudeedge",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const waitForDelta = (needle: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for delta "${needle}"`)),
            3_000,
          );
          const unsub = kernel.engine.events.subscribe("run.delta", `t-${needle}`, (raw) => {
            if (((raw as { text?: string }).text ?? "").includes(needle)) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      const waitForMessage = (body: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for message "${body}"`)),
            3_000,
          );
          const unsub = kernel.engine.events.subscribe("message.created", `m-${body}`, (raw) => {
            const msg = (raw as { message?: { body?: string } }).message;
            if (msg?.body === body) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      // 1. Unresponsive cancel mid-background-turn recycles the process onto a fresh PID
      const hangStarted = waitForDelta("BG_HANG_START");
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_UNRESPONSIVE" }),
      });
      await hangStarted;
      const cancelRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        { method: "POST", headers, body: JSON.stringify({ agentId: agent.id }) },
      );
      expect(cancelRes.status).toBe(200);
      expect(await kernel.orchestrator.waitForIdle(3_000)).toBe(true);

      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "AFTER_UNRESPONSIVE_RECYCLE" }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const log1 = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { pid: number; kind: string; text?: string });
      const hangPid = log1.find(
        (e) => e.kind === "user" && e.text?.includes("LAUNCH_BG_UNRESPONSIVE"),
      )?.pid;
      const afterPid = log1.find(
        (e) => e.kind === "user" && e.text?.includes("AFTER_UNRESPONSIVE_RECYCLE"),
      )?.pid;
      expect(hangPid).toBeDefined();
      expect(afterPid).toBeDefined();
      expect(afterPid).not.toBe(hangPid);
      expect(isAlive(hangPid as number)).toBe(false);
      expect(
        kernel.chat
          .listMessages("channel", ch.id)
          .some((m) => m.body === "FG_ECHO:AFTER_UNRESPONSIVE_RECYCLE"),
      ).toBe(true);

      // 2. Declined unfinished background turn (agent removed before wakeup) recycles dirty stdout
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_DECLINED" }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      // Remove agent from channel before the 30ms background turn arrives -> host declines!
      kernel.chat.setConversationMembers("channel", ch.id, []);
      await Bun.sleep(90);
      // Re-add agent and send a fresh foreground turn BEFORE the 150ms stale result would have fired
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "CLEAN_AFTER_DECLINED_BG" }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const msgsAfterDecline = kernel.chat.listMessages("channel", ch.id);
      expect(msgsAfterDecline.some((m) => m.body === "FG_ECHO:CLEAN_AFTER_DECLINED_BG")).toBe(true);
      expect(msgsAfterDecline.some((m) => m.body.includes("BG_DECLINED_STALE_RESULT"))).toBe(false);

      // 3. Reloading runtime-claude cleanly rebinds onBackgroundTurn to the new provider instance
      await kernel.engine.reloadPlugin("@agentx/plugin-runtime-claude");
      const bgAfterReload = waitForMessage("Background command finished: OK");
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_REPLY" }),
      });
      await bgAfterReload;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 4. Graceful kernel.shutdown() mid-background-turn kills child & exits with zero DB errors
      const hangBeforeShutdown = waitForDelta("BG_HANG_START");
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_UNRESPONSIVE" }),
      });
      await hangBeforeShutdown;
      const logBeforeShutdown = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { pid: number; kind: string });
      const shutdownPid = logBeforeShutdown[logBeforeShutdown.length - 1]?.pid;
      expect(shutdownPid).toBeDefined();

      await kernel.shutdown();
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toHaveLength(0);
      expect(isAlive(shutdownPid as number)).toBe(false);
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Batch 3c R1 regressions: same-batch stdout boundaries (FG+BG, BG1+BG2, FG+Ask), preparing-vs-bg deadlock with default 30s timeout, and consecutive BG2 during slow run.completed", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bg-r1-"));
    const logFile = join(tmpDir, "claude-bg-r1.log");
    const mockCmd = writeMockClaudeBgScript(tmpDir, logFile);
    // Use DEFAULT 30_000ms claimTimeoutMs and DEFAULT 10_000ms reserveTimeoutMs to prove zero deadlock!
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-cbg-r1" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 500,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbg-r1",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: tmpDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "claude-bg-r1",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeR1",
        handle: "clauder1",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const sendMsg = async (body: string): Promise<{ id: string }> => {
        const res = await kernel.httpApp.request(
          `/api/core/conversations/channel/${ch.id}/messages`,
          { method: "POST", headers, body: JSON.stringify({ body }) },
        );
        expect(res.status).toBe(201);
        return (await res.json()) as { id: string };
      };

      const waitForMsgBody = (body: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for "${body}"`)),
            3_000,
          );
          const unsub = kernel.engine.events.subscribe("message.created", `r1-${body}`, (raw) => {
            const msg = (raw as { message?: { body?: string } }).message;
            if (msg?.body === body) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      // --- P1 #1 Scenario A: FG result + BG1 in single stdout.write ---
      const bg1Seen = waitForMsgBody("BG1_BATCH");
      const mCombined = await sendMsg("BATCH_FG_AND_BG");
      await bg1Seen;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // BG1 must ALREADY be persisted standalone BEFORE NEXT is sent!
      const preNext = kernel.chat.listMessages("channel", ch.id);
      const fgCombined = preNext.find((m) => m.body === "FG:combined");
      const bg1 = preNext.find((m) => m.body === "BG1_BATCH");
      expect(fgCombined?.replyToId).toBe(mCombined.id);
      expect(bg1?.replyToId).toBeNull();
      expect((bg1?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );

      const mNextA = await sendMsg("NEXT_A");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const fgNextA = kernel.chat
        .listMessages("channel", ch.id)
        .find((m) => m.body === "FG_ECHO:NEXT_A");
      expect(fgNextA?.replyToId).toBe(mNextA.id);
      expect(
        (fgNextA?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBeUndefined();

      // --- P1 #1 Scenario B: Consecutive BG1 + BG2 in single stdout.write ---
      const bgSeq2Seen = waitForMsgBody("BG_SEQ_2");
      await sendMsg("BATCH_TWO_BG");
      await bgSeq2Seen;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const mNextB = await sendMsg("NEXT_B");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const msgsB = kernel.chat.listMessages("channel", ch.id);
      const seq1 = msgsB.find((m) => m.body === "BG_SEQ_1");
      const seq2 = msgsB.find((m) => m.body === "BG_SEQ_2");
      const fgNextB = msgsB.find((m) => m.body === "FG_ECHO:NEXT_B");
      expect(seq1?.replyToId).toBeNull();
      expect(seq2?.replyToId).toBeNull();
      expect((seq1?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );
      expect((seq2?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );
      expect(fgNextB?.replyToId).toBe(mNextB.id);

      // --- R2 P1 #1: Result-only BG1 + BG2 in single stdout.write must deliver BOTH BG1 and BG2 ---
      const resOnlyBg2Seen = waitForMsgBody("BG_AFTER_RES_ONLY_2");
      await sendMsg("BATCH_RESULT_ONLY_AND_BG2");
      await resOnlyBg2Seen;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const mNextResOnly = await sendMsg("NEXT_AFTER_RES_ONLY");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const msgsResOnly = kernel.chat.listMessages("channel", ch.id);
      const resOnly1 = msgsResOnly.find((m) => m.body === "BG_RES_ONLY_1");
      const resOnly2 = msgsResOnly.find((m) => m.body === "BG_AFTER_RES_ONLY_2");
      const fgNextResOnly = msgsResOnly.find((m) => m.body === "FG_ECHO:NEXT_AFTER_RES_ONLY");
      expect(resOnly1?.replyToId).toBeNull();
      expect(resOnly2?.replyToId).toBeNull();
      expect((resOnly1?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );
      expect((resOnly2?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );
      expect(fgNextResOnly?.replyToId).toBe(mNextResOnly.id);

      // --- P1 #1 Scenario C: FG result + idle AskUserQuestion in single stdout.write ---
      const inputRequests: unknown[] = [];
      const unsubReq = kernel.engine.events.subscribe("run.input_request", "r1-ask", (ev) => {
        inputRequests.push(ev);
      });
      await sendMsg("BATCH_FG_AND_ASK");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const mNextC = await sendMsg("NEXT_C");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      unsubReq();

      expect(inputRequests).toHaveLength(0);
      const fgNextC = kernel.chat
        .listMessages("channel", ch.id)
        .find((m) => m.body === "FG_ECHO:NEXT_C");
      expect(fgNextC?.replyToId).toBe(mNextC.id);
      const logEntriesC = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as {
              pid: number;
              kind: string;
              response?: { request_id?: string; response?: { behavior?: string } };
            },
        );
      const batchAskResp = logEntriesC.find(
        (e) => e.kind === "control_response" && e.response?.request_id === "batch_idle_ask_1",
      );
      expect(batchAskResp?.response?.response?.behavior).toBe("deny");

      // --- P1 #3: Separate-timer BG2 arrives during BG1's slow (160ms) run.completed listener ---
      let sepBgCompleted = 0;
      const unsubSlowDone = kernel.engine.events.subscribe(
        "run.completed",
        "r1-slow-done",
        async (raw) => {
          const msgId = (raw as { messageId?: string }).messageId;
          const msg = msgId
            ? kernel.chat.listMessages("channel", ch.id).find((m) => m.id === msgId)
            : undefined;
          if (msg?.body === "SEP_BG_1") {
            sepBgCompleted += 1;
            await Bun.sleep(160);
          }
        },
      );
      const sepBg2Seen = waitForMsgBody("SEP_BG_2");
      await sendMsg("SEPARATE_TWO_BG");
      await sepBg2Seen;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      unsubSlowDone();
      expect(sepBgCompleted).toBe(1);

      const mNextSep = await sendMsg("NEXT_AFTER_SEP_BG");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const msgsSep = kernel.chat.listMessages("channel", ch.id);
      expect(msgsSep.find((m) => m.body === "SEP_BG_1")?.replyToId).toBeNull();
      expect(msgsSep.find((m) => m.body === "SEP_BG_2")?.replyToId).toBeNull();
      expect(msgsSep.find((m) => m.body === "FG_ECHO:NEXT_AFTER_SEP_BG")?.replyToId).toBe(
        mNextSep.id,
      );
      // Scenarios A + B + C + P1 #3 all reused the EXACT SAME single persistent Claude PID!
      const pidsBeforeDeadlockTest = new Set(
        readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { pid: number; kind: string })
          .filter((e) => e.kind === "user")
          .map((e) => e.pid),
      );
      expect(pidsBeforeDeadlockTest.size).toBe(1);

      // --- P1 #2: Foreground run.started listener delays 160ms while BG wakes up at 80ms ---
      // Test BOTH completed BG (same-batch) and streaming unfinished BG with DEFAULT 30s claim timeout!
      const failedRuns: unknown[] = [];
      const unsubFail = kernel.engine.events.subscribe("run.failed", "r1-fail", (ev) => {
        failedRuns.push(ev);
      });
      let delayNextStarted = false;
      const unsubSlowStart = kernel.engine.events.subscribe(
        "run.started",
        "r1-slow-start",
        async () => {
          if (delayNextStarted) {
            delayNextStarted = false;
            await Bun.sleep(160);
          }
        },
      );

      // Variant 1 (R2 P2): Completed BG arrives during slow run.started -> BG1 PRESERVED + NEXT/THIRD succeed on SAME PID!
      await sendMsg("PREP_DEADLOCK_COMPLETE");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const bgCompletePreserved = waitForMsgBody("BG_RACE_COMPLETE");
      delayNextStarted = true;
      const t0 = Date.now();
      const mNextP1 = await sendMsg("NEXT_P1");
      const mThirdP1 = await sendMsg("THIRD_P1");
      await bgCompletePreserved;
      expect(await kernel.orchestrator.waitForIdle(3_000)).toBe(true);
      expect(Date.now() - t0).toBeLessThan(2_500);

      // Still the exact same PID across Scenarios A, B, R2-result-only, C, P1 #3, and Variant 1!
      const pidsAfterVariant1 = new Set(
        readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { pid: number; kind: string })
          .filter((e) => e.kind === "user")
          .map((e) => e.pid),
      );
      expect(pidsAfterVariant1.size).toBe(1);

      // Variant 2: Unfinished streaming BG arrives during slow run.started (default 30s claim timeout!)
      await sendMsg("PREP_DEADLOCK_STREAMING");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      delayNextStarted = true;
      const t1 = Date.now();
      const mNextP2 = await sendMsg("NEXT_P2");
      const mThirdP2 = await sendMsg("THIRD_P2");
      expect(await kernel.orchestrator.waitForIdle(3_000)).toBe(true);
      expect(Date.now() - t1).toBeLessThan(2_500);

      unsubSlowStart();
      unsubFail();

      expect(failedRuns).toHaveLength(0);
      const finalMsgs = kernel.chat.listMessages("channel", ch.id);
      const preservedBg = finalMsgs.find((m) => m.body === "BG_RACE_COMPLETE");
      expect(preservedBg?.replyToId).toBeNull();
      expect(
        (preservedBg?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBe(true);
      expect(finalMsgs.find((m) => m.body === "FG_ECHO:NEXT_P1")?.replyToId).toBe(mNextP1.id);
      expect(finalMsgs.find((m) => m.body === "FG_ECHO:THIRD_P1")?.replyToId).toBe(mThirdP1.id);
      expect(finalMsgs.find((m) => m.body === "FG_ECHO:NEXT_P2")?.replyToId).toBe(mNextP2.id);
      expect(finalMsgs.find((m) => m.body === "FG_ECHO:THIRD_P2")?.replyToId).toBe(mThirdP2.id);
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Batch 3c R3 regressions: complete+streaming mixed batch preserves both in order, and member removal / cancel clears all queued detached turns", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bg-r3-"));
    const logFile = join(tmpDir, "claude-bg-r3.log");
    const mockCmd = writeMockClaudeBgScript(tmpDir, logFile);
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-cbg-r3" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 500,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbg-r3",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: tmpDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "claude-bg-r3",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeR3",
        handle: "clauder3",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const sendMsg = async (body: string): Promise<{ id: string }> => {
        const res = await kernel.httpApp.request(
          `/api/core/conversations/channel/${ch.id}/messages`,
          { method: "POST", headers, body: JSON.stringify({ body }) },
        );
        expect(res.status).toBe(201);
        return (await res.json()) as { id: string };
      };

      const waitForMsgBody = (body: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for "${body}"`)),
            3_000,
          );
          const unsub = kernel.engine.events.subscribe("message.created", `r3-${body}`, (raw) => {
            const msg = (raw as { message?: { body?: string } }).message;
            if (msg?.body === body) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      // 1. R3 P1: Complete BG1 + unfinished streaming BG2 in a SINGLE stdout.write -> BOTH delivered in order on SAME PID!
      const mix2Seen = waitForMsgBody("BG_MIX_2_STREAM");
      await sendMsg("BATCH_COMPLETE_AND_STREAMING");
      await mix2Seen;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const msgsMix = kernel.chat.listMessages("channel", ch.id);
      const idx1 = msgsMix.findIndex((m) => m.body === "BG_MIX_1");
      const idx2 = msgsMix.findIndex((m) => m.body === "BG_MIX_2_STREAM");
      expect(idx1).toBeGreaterThanOrEqual(0);
      expect(idx2).toBeGreaterThan(idx1);
      expect(msgsMix[idx1]?.replyToId).toBeNull();
      expect(msgsMix[idx2]?.replyToId).toBeNull();
      expect(
        (msgsMix[idx1]?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBe(true);
      expect(
        (msgsMix[idx2]?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBe(true);

      // 2. R3 P2a: Member removed while [BG_STALE_1, BG_STALE_2] are queued behind slow FG run.completed
      //    -> BOTH dropped and NEVER resurrect after agent is re-added!
      const unsubSlowRm = kernel.engine.events.subscribe(
        "run.completed",
        "r3-slow-rm",
        async (raw) => {
          const msgId = (raw as { messageId?: string }).messageId;
          const msg = msgId
            ? kernel.chat.listMessages("channel", ch.id).find((m) => m.id === msgId)
            : undefined;
          if (msg?.body === "FG:stale_rm") {
            await Bun.sleep(100);
            // Both BG_STALE_1 and BG_STALE_2 have already arrived at 30ms into DetachedBackgroundQueue!
            kernel.chat.setConversationMembers("channel", ch.id, []);
          }
        },
      );
      await sendMsg("BATCH_TWO_STALE_FOR_REMOVAL");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      unsubSlowRm();

      // Re-add agent and send a normal foreground turn -> neither BG_STALE_1 nor BG_STALE_2 may appear!
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);
      const mAfterReadd = await sendMsg("NEXT_AFTER_READD");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const msgsAfterReadd = kernel.chat.listMessages("channel", ch.id);
      expect(msgsAfterReadd.find((m) => m.body === "FG_ECHO:NEXT_AFTER_READD")?.replyToId).toBe(
        mAfterReadd.id,
      );
      expect(msgsAfterReadd.some((m) => m.body === "BG_STALE_1")).toBe(false);
      expect(msgsAfterReadd.some((m) => m.body === "BG_STALE_2")).toBe(false);

      // 3. R3 P2b: Cancel invoked while [BG_CANCEL_1, BG_CANCEL_2] are queued behind slow FG run.completed
      //    -> BOTH cleared and NEVER resurrect after next foreground turn!
      const unsubSlowCancel = kernel.engine.events.subscribe(
        "run.completed",
        "r3-slow-cancel",
        async (raw) => {
          const msgId = (raw as { messageId?: string }).messageId;
          const msg = msgId
            ? kernel.chat.listMessages("channel", ch.id).find((m) => m.id === msgId)
            : undefined;
          if (msg?.body === "FG:stale_cancel") {
            await Bun.sleep(100);
            await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/cancel`, {
              method: "POST",
              headers,
              body: JSON.stringify({ agentId: agent.id }),
            });
          }
        },
      );
      await sendMsg("BATCH_TWO_STALE_FOR_CANCEL");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      unsubSlowCancel();

      const mAfterCancel = await sendMsg("NEXT_AFTER_DETACHED_CANCEL");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const msgsAfterCancel = kernel.chat.listMessages("channel", ch.id);
      expect(
        msgsAfterCancel.find((m) => m.body === "FG_ECHO:NEXT_AFTER_DETACHED_CANCEL")?.replyToId,
      ).toBe(mAfterCancel.id);
      expect(msgsAfterCancel.some((m) => m.body === "BG_CANCEL_1")).toBe(false);
      expect(msgsAfterCancel.some((m) => m.body === "BG_CANCEL_2")).toBe(false);

      // Entire R3 test reused a single persistent Claude PID!
      const pidsR3 = new Set(
        readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { pid: number; kind: string })
          .filter((e) => e.kind === "user")
          .map((e) => e.pid),
      );
      expect(pidsR3.size).toBe(1);
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Batch 3c R4 regressions: 3 consecutive BG turns during foreground preparing, and trailing completed/streaming stdout after cancel synchronization", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bg-r4-"));
    const logFile = join(tmpDir, "claude-bg-r4.log");
    const mockCmd = writeMockClaudeBgScript(tmpDir, logFile);
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-cbg-r4" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 500,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbg-r4",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: tmpDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "claude-bg-r4",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeR4",
        handle: "clauder4",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const sendMsg = async (body: string): Promise<{ id: string }> => {
        const res = await kernel.httpApp.request(
          `/api/core/conversations/channel/${ch.id}/messages`,
          { method: "POST", headers, body: JSON.stringify({ body }) },
        );
        expect(res.status).toBe(201);
        return (await res.json()) as { id: string };
      };

      const waitForMsgBody = (body: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for "${body}"`)),
            3_000,
          );
          const unsub = kernel.engine.events.subscribe("message.created", `r4-${body}`, (raw) => {
            const msg = (raw as { message?: { body?: string } }).message;
            if (msg?.body === body) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      const waitForDelta = (needle: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for delta "${needle}"`)),
            3_000,
          );
          const unsub = kernel.engine.events.subscribe("run.delta", `r4-d-${needle}`, (raw) => {
            const text = (raw as { text?: string }).text ?? "";
            if (text.includes(needle)) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      const inputRequests: unknown[] = [];
      const unsubAsk = kernel.engine.events.subscribe("run.input_request", "r4-ask", (ev) => {
        inputRequests.push(ev);
      });

      let delayNextStartMs = 0;
      const unsubSlowStart = kernel.engine.events.subscribe(
        "run.started",
        "r4-slow-start",
        async () => {
          if (delayNextStartMs > 0) {
            const ms = delayNextStartMs;
            delayNextStartMs = 0;
            await Bun.sleep(ms);
          }
        },
      );

      // --- R4 P1 #1a: 3 consecutive BG turns (80ms: BG1+BG2_a, 110ms: BG2_r+idleAsk+BG3_r) during 175ms preparing ---
      await sendMsg("PREP_THREE_BG");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const bgPrep3Seen = waitForMsgBody("BG_PREP_3");
      delayNextStartMs = 175;
      const mNext1a = await sendMsg("NEXT_R4_1A");
      const mThird1a = await sendMsg("THIRD_R4_1A");
      await bgPrep3Seen;
      expect(await kernel.orchestrator.waitForIdle(3_000)).toBe(true);

      const msgs1a = kernel.chat.listMessages("channel", ch.id);
      const bg1a = msgs1a.find((m) => m.body === "BG_PREP_1");
      const bg2a = msgs1a.find((m) => m.body === "BG_PREP_2");
      const bg3a = msgs1a.find((m) => m.body === "BG_PREP_3");
      const fgNext1a = msgs1a.find((m) => m.body === "FG_ECHO:NEXT_R4_1A");
      const fgThird1a = msgs1a.find((m) => m.body === "FG_ECHO:THIRD_R4_1A");

      expect(bg1a?.replyToId).toBeNull();
      expect(bg2a?.replyToId).toBeNull();
      expect(bg3a?.replyToId).toBeNull();
      expect((bg1a?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );
      expect((bg2a?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );
      expect((bg3a?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );
      expect(msgs1a.findIndex((m) => m.body === "BG_PREP_1")).toBeLessThan(
        msgs1a.findIndex((m) => m.body === "BG_PREP_2"),
      );
      expect(msgs1a.findIndex((m) => m.body === "BG_PREP_2")).toBeLessThan(
        msgs1a.findIndex((m) => m.body === "BG_PREP_3"),
      );
      expect(fgNext1a?.replyToId).toBe(mNext1a.id);
      expect(
        (fgNext1a?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBeUndefined();
      expect(fgThird1a?.replyToId).toBe(mThird1a.id);
      expect(
        (fgThird1a?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBeUndefined();

      // Same single PID reused across PREP_THREE_BG, NEXT_R4_1A, and THIRD_R4_1A!
      const pidsAfter1a = new Set(
        readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { pid: number; kind: string })
          .filter((e) => e.kind === "user")
          .map((e) => e.pid),
      );
      expect(pidsAfter1a.size).toBe(1);

      // --- R4 P1 #2a: Interrupt confirmation + trailing result BG2 + idle AskUserQuestion in SAME stdout.write ---
      const canceledEvents: unknown[] = [];
      const unsubCancel = kernel.engine.events.subscribe("run.canceled", "r4-cancel", (ev) => {
        canceledEvents.push(ev);
      });
      const trailStart = waitForDelta("BG_CANCEL_TRAIL_START");
      await sendMsg("TRAIL_RES_ON_CANCEL");
      await trailStart;
      const cancelRes1 = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        { method: "POST", headers, body: JSON.stringify({ agentId: agent.id }) },
      );
      expect(cancelRes1.status).toBe(200);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(canceledEvents.length).toBeGreaterThanOrEqual(1);

      const mNext2a = await sendMsg("NEXT_R4_2A");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const mThird2a = await sendMsg("THIRD_R4_2A");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const msgs2a = kernel.chat.listMessages("channel", ch.id);
      expect(msgs2a.some((m) => m.body === "BG_TRAIL_2")).toBe(false);
      const fgNext2a = msgs2a.find((m) => m.body === "FG_ECHO:NEXT_R4_2A");
      const fgThird2a = msgs2a.find((m) => m.body === "FG_ECHO:THIRD_R4_2A");
      expect(fgNext2a?.replyToId).toBe(mNext2a.id);
      expect(
        (fgNext2a?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBeUndefined();
      expect(fgThird2a?.replyToId).toBe(mThird2a.id);
      expect(
        (fgThird2a?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBeUndefined();

      // Still the exact same single PID through 1a AND 2a!
      const logEntries2a = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as {
              pid: number;
              kind: string;
              response?: { request_id?: string; response?: { behavior?: string } };
            },
        );
      const pidsAfter2a = new Set(logEntries2a.filter((e) => e.kind === "user").map((e) => e.pid));
      expect(pidsAfter2a.size).toBe(1);
      // Both idle AskUserQuestion control_requests were answered with deny and never surfaced to UI!
      expect(inputRequests).toHaveLength(0);
      expect(
        logEntries2a.find(
          (e) =>
            e.kind === "control_response" && e.response?.request_id === "idle_ask_between_prep_bg",
        )?.response?.response?.behavior,
      ).toBe("deny");
      expect(
        logEntries2a.find(
          (e) =>
            e.kind === "control_response" && e.response?.request_id === "idle_ask_after_cancel",
        )?.response?.response?.behavior,
      ).toBe("deny");

      // --- R4 P1 #1b: 2 completed BG turns + 1 unfinished streaming BG3 during 175ms preparing -> detach 1&2, recycle 3 ---
      await sendMsg("PREP_TWO_COMPLETE_AND_STREAMING");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const mixPrep2Seen = waitForMsgBody("BG_MIX_PREP_2");
      delayNextStartMs = 175;
      const mNext1b = await sendMsg("NEXT_R4_1B");
      const mThird1b = await sendMsg("THIRD_R4_1B");
      await mixPrep2Seen;
      expect(await kernel.orchestrator.waitForIdle(3_000)).toBe(true);

      const msgs1b = kernel.chat.listMessages("channel", ch.id);
      expect(msgs1b.find((m) => m.body === "BG_MIX_PREP_1")?.replyToId).toBeNull();
      expect(msgs1b.find((m) => m.body === "BG_MIX_PREP_2")?.replyToId).toBeNull();
      expect(msgs1b.some((m) => m.body === "BG_MIX_PREP_3_UNFINISHED")).toBe(false);
      expect(msgs1b.find((m) => m.body === "FG_ECHO:NEXT_R4_1B")?.replyToId).toBe(mNext1b.id);
      expect(msgs1b.find((m) => m.body === "FG_ECHO:THIRD_R4_1B")?.replyToId).toBe(mThird1b.id);

      // --- R4 P1 #2b: Interrupt confirmation + trailing UNFINISHED streaming BG2 -> recycle dirty process ---
      const trailStreamStart = waitForDelta("BG_CANCEL_STREAM_START");
      await sendMsg("TRAIL_STREAM_ON_CANCEL");
      await trailStreamStart;
      const cancelRes2 = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        { method: "POST", headers, body: JSON.stringify({ agentId: agent.id }) },
      );
      expect(cancelRes2.status).toBe(200);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const mNext2b = await sendMsg("NEXT_R4_2B");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const mThird2b = await sendMsg("THIRD_R4_2B");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      // Wait past the old process's 200ms timer to prove it was killed & never leaked!
      await Bun.sleep(250);

      const msgs2b = kernel.chat.listMessages("channel", ch.id);
      expect(msgs2b.some((m) => m.body === "BG_TRAIL_UNFINISHED")).toBe(false);
      const fgNext2b = msgs2b.find((m) => m.body === "FG_ECHO:NEXT_R4_2B");
      const fgThird2b = msgs2b.find((m) => m.body === "FG_ECHO:THIRD_R4_2B");
      expect(fgNext2b?.replyToId).toBe(mNext2b.id);
      expect(
        (fgNext2b?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBeUndefined();
      expect(fgThird2b?.replyToId).toBe(mThird2b.id);
      expect(
        (fgThird2b?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn,
      ).toBeUndefined();

      unsubCancel();
      unsubSlowStart();
      unsubAsk();
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
