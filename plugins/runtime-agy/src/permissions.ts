import type { RuntimeEvent } from "@agentx/plugin-sdk";
import { type AgyRecord, strVal } from "./model.ts";
import {
  type AgyPermissionChoice,
  buildPermissionCancelledResponse,
  buildPermissionSelectedResponse,
  findPermissionChoiceByKind,
  permissionQuestionFromParams,
  selectPermissionOption,
} from "./protocol.ts";
import type { AgyRpcClient } from "./rpc.ts";

interface PendingPermission {
  requestId: string | number;
  choices: AgyPermissionChoice[];
}

let agyQuestionSeq = 0;

/**
 * Manages ACP `session/request_permission` server-to-client requests for one turn,
 * enforcing session isolation, cancel-time rejection, and write-before-delete answers.
 */
export class AgyPermissionTracker {
  private readonly pending = new Map<string, PendingPermission>();

  async handleRequest(params: {
    reqId: string | number;
    reqParams: AgyRecord | undefined;
    activeSessionId: string;
    allow: boolean;
    autoApprove: boolean;
    rpc: AgyRpcClient;
    pushEvent: (ev: RuntimeEvent) => void;
  }): Promise<void> {
    const { reqId, reqParams, activeSessionId, allow, autoApprove, rpc, pushEvent } = params;
    const msgSessionId = strVal(reqParams, "sessionId");
    const isForeign = Boolean(msgSessionId && activeSessionId && msgSessionId !== activeSessionId);

    if (!allow || isForeign) {
      await this.decline(reqId, rpc);
      return;
    }

    const { question, toolCallId, choices } = permissionQuestionFromParams(reqParams);
    if (autoApprove) {
      const allowId = findPermissionChoiceByKind(choices, true);
      if (allowId) {
        await rpc.respond(reqId, buildPermissionSelectedResponse(allowId));
        return;
      }
    }

    const questionId = `agy_perm_${Date.now()}_${++agyQuestionSeq}`;
    this.pending.set(questionId, { requestId: reqId, choices });
    pushEvent({
      type: "input_request",
      request: {
        questionId,
        question,
        toolCallId: toolCallId || undefined,
        options: choices.map((c) => ({ label: c.name })),
      },
    });
  }

  async decline(reqId: string | number, rpc: AgyRpcClient): Promise<void> {
    try {
      await rpc.respond(reqId, buildPermissionCancelledResponse());
    } catch {
      // ignore if process exited
    }
  }

  async cancelAll(rpc: AgyRpcClient): Promise<void> {
    if (this.pending.size === 0) return;
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      await this.decline(entry.requestId, rpc);
    }
  }

  async answer(questionId: string, answerText: string, rpc: AgyRpcClient): Promise<void> {
    const entry = this.pending.get(questionId);
    if (!entry) throw new Error(`No pending agy permission request "${questionId}"`);
    if (rpc.isClosed) throw new Error("agy acp process is no longer alive");
    const chosen = selectPermissionOption(entry.choices, answerText);
    const response = chosen
      ? buildPermissionSelectedResponse(chosen)
      : buildPermissionCancelledResponse();
    await rpc.respond(entry.requestId, response);
    this.pending.delete(questionId);
  }

  clear(): void {
    this.pending.clear();
  }
}
