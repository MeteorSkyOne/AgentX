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

export interface PendingPermission {
  requestId: string | number;
  choices: AgyPermissionChoice[];
}

let agyQuestionSeq = 0;

function reqIdKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Manages ACP `session/request_permission` server-to-client requests for one turn,
 * enforcing strict session ownership, synchronous cancel latching, at-most-once
 * response per ACP request ID, and write-before-delete answers.
 */
export class AgyPermissionTracker {
  private readonly pending = new Map<string, PendingPermission>();
  private readonly queuedCancels: PendingPermission[] = [];
  private readonly respondedIds = new Set<string>();
  private closed = false;

  reset(): void {
    this.pending.clear();
    this.queuedCancels.length = 0;
    this.respondedIds.clear();
    this.closed = false;
  }

  /**
   * Synchronously latches cancellation so no concurrent `answer()` can slip through
   * once AbortSignal or `interrupt()` fires, preserving pending requests for `flushCancels()`.
   */
  beginCancel(): void {
    this.closed = true;
    for (const entry of this.pending.values()) {
      this.queuedCancels.push(entry);
    }
    this.pending.clear();
  }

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
    const msgSessionId = strVal(reqParams, "sessionId").trim();
    const isAuthorizedSession = Boolean(
      msgSessionId && activeSessionId && msgSessionId === activeSessionId,
    );

    if (this.closed || !allow || !isAuthorizedSession) {
      await this.decline(reqId, rpc);
      return;
    }

    const { question, toolCallId, choices } = permissionQuestionFromParams(reqParams);
    if (autoApprove) {
      const allowId = findPermissionChoiceByKind(choices, true, { allowPersistent: true });
      if (allowId) {
        const key = reqIdKey(reqId);
        if (this.respondedIds.has(key)) return;
        this.respondedIds.add(key);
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
    const key = reqIdKey(reqId);
    if (this.respondedIds.has(key)) return;
    this.respondedIds.add(key);
    try {
      await rpc.respond(reqId, buildPermissionCancelledResponse());
    } catch {
      // ignore if process exited
    }
  }

  async flushCancels(rpc: AgyRpcClient): Promise<void> {
    this.beginCancel();
    const entries = this.queuedCancels.splice(0, this.queuedCancels.length);
    for (const entry of entries) {
      await this.decline(entry.requestId, rpc);
    }
  }

  async answer(questionId: string, answerText: string, rpc: AgyRpcClient): Promise<void> {
    if (this.closed) {
      throw new Error("agy turn is no longer accepting permission answers");
    }
    const entry = this.pending.get(questionId);
    if (!entry) throw new Error(`No pending agy permission request "${questionId}"`);
    if (rpc.isClosed) throw new Error("agy acp process is no longer alive");

    const key = reqIdKey(entry.requestId);
    if (this.respondedIds.has(key)) {
      this.pending.delete(questionId);
      throw new Error(`Permission request "${questionId}" was already resolved`);
    }

    const chosen = selectPermissionOption(entry.choices, answerText);
    const response = chosen
      ? buildPermissionSelectedResponse(chosen)
      : buildPermissionCancelledResponse();
    this.respondedIds.add(key);
    try {
      await rpc.respond(entry.requestId, response);
      this.pending.delete(questionId);
    } catch (err) {
      if (!this.closed) this.respondedIds.delete(key);
      throw err;
    }
  }

  clear(): void {
    this.closed = true;
    this.pending.clear();
    this.queuedCancels.length = 0;
  }
}
