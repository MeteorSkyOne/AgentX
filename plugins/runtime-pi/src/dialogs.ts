import type { RuntimeEvent } from "@agentx/plugin-sdk";
import { type PiRecord, strVal } from "./model.ts";
import {
  buildCancelledExtensionUIResponse,
  buildExtensionUIResponse,
  DIALOG_UI_METHODS,
  parseExtensionUIQuestion,
} from "./protocol.ts";
import type { PiRpcClient } from "./rpc.ts";

interface PendingDialog {
  requestId: string;
  method: string;
}

let piQuestionSeq = 0;

/**
 * Manages pi `extension_ui_request` dialogs & notifications for one turn,
 * enforcing write-before-delete on answers and immediate cancellation replies.
 */
export class PiDialogTracker {
  private readonly pending = new Map<string, PendingDialog>();

  async handleRequest(params: {
    rec: PiRecord;
    allow: boolean;
    rpc: PiRpcClient;
    pushEvent: (ev: RuntimeEvent) => void;
  }): Promise<void> {
    const { rec, allow, rpc, pushEvent } = params;
    const method = strVal(rec, "method");
    if (method === "notify") {
      const level = strVal(rec, "notifyType");
      const prefix =
        level && level !== "info" ? `${level[0]?.toUpperCase() ?? ""}${level.slice(1)}: ` : "";
      const text = `${prefix}${strVal(rec, "message")}`.trim();
      if (text) pushEvent({ type: "delta", text: "", process: [{ type: "thinking", text }] });
      return;
    }
    if (!DIALOG_UI_METHODS.has(method)) return;
    if (!allow) {
      await this.decline(rec, rpc);
      return;
    }
    const parsed = parseExtensionUIQuestion(rec, `pi_q_${Date.now()}_${++piQuestionSeq}`);
    if (!parsed) return;
    this.pending.set(parsed.request.questionId, {
      requestId: parsed.requestId,
      method: parsed.method,
    });
    pushEvent({ type: "input_request", request: parsed.request });
  }

  async decline(rec: PiRecord, rpc: PiRpcClient): Promise<void> {
    if (!DIALOG_UI_METHODS.has(strVal(rec, "method"))) return;
    const requestId = strVal(rec, "id");
    if (!requestId) return;
    try {
      await rpc.send(buildCancelledExtensionUIResponse(requestId));
    } catch {
      // ignore if process exited
    }
  }

  async cancelAll(rpc: PiRpcClient): Promise<void> {
    if (this.pending.size === 0) return;
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      try {
        await rpc.send(buildCancelledExtensionUIResponse(entry.requestId));
      } catch {
        // ignore if process exited
      }
    }
  }

  async answer(questionId: string, answerText: string, rpc: PiRpcClient): Promise<void> {
    const entry = this.pending.get(questionId);
    if (!entry) throw new Error(`No pending pi input request "${questionId}"`);
    if (rpc.isClosed) throw new Error("pi process is no longer alive");
    await rpc.send(buildExtensionUIResponse(entry.requestId, entry.method, answerText));
    this.pending.delete(questionId);
  }

  clear(): void {
    this.pending.clear();
  }
}
