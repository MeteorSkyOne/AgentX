import type { RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import type { PendingInputTracker } from "./input-requests.ts";
import {
  buildCodexApprovalResponse,
  buildCodexThreadParams,
  buildCodexThreadResumeParams,
  isForeignCodexMessage,
  isStaleCodexThreadError,
  strField,
} from "./protocol.ts";
import type { CodexRpcClient, JsonRpcMessage } from "./rpc.ts";

export async function ensureCodexThread(params: {
  rpc: CodexRpcClient;
  req: StartSessionRequest;
  threadId: string;
  signal: AbortSignal;
  onRecycle: () => Promise<void>;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<string | null> {
  const { rpc, req, signal, onRecycle, pushEvent } = params;
  if (!params.threadId) {
    const res = await rpc.call("thread/start", buildCodexThreadParams(req), signal);
    const thread = res.thread as Record<string, unknown> | undefined;
    const tid = strField(thread, "id");
    if (!tid) {
      throw new Error("Codex thread/start returned missing thread id");
    }
    rpc.recordLoadedThread(tid, strField(res, "model"), true);
    return tid;
  }
  if (!rpc.loadedThreads.has(params.threadId)) {
    try {
      const res = await rpc.call(
        "thread/resume",
        buildCodexThreadResumeParams(req, params.threadId),
        signal,
      );
      const thread = res.thread as Record<string, unknown> | undefined;
      const resumedId = strField(thread, "id") || params.threadId;
      rpc.recordLoadedThread(resumedId, strField(res, "model"));
      return resumedId;
    } catch (err) {
      if (signal.aborted) {
        pushEvent({ type: "canceled" });
        return null;
      }
      if (rpc.isClosed) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const stale = isStaleCodexThreadError(message);
      if (stale) await onRecycle();
      pushEvent({
        type: "failed",
        error: message,
        staleSession: stale || undefined,
      });
      return null;
    }
  }
  return params.threadId;
}

export async function synchronizeCodexTurnCancel(params: {
  rpc: CodexRpcClient;
  threadId: string;
  activeTurnId: string;
  turnStartSent: boolean;
  interruptTimeoutMs: number;
  handleServerRequest: (msg: JsonRpcMessage, foreign: boolean, aborted: boolean) => Promise<void>;
}): Promise<boolean> {
  const { rpc, threadId, activeTurnId, turnStartSent, interruptTimeoutMs, handleServerRequest } =
    params;
  const deadline = Date.now() + interruptTimeoutMs;
  let boundaryConfirmed = rpc.isClosed || !turnStartSent;

  while (!boundaryConfirmed && activeTurnId) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    const read = await rpc.nextNotification(undefined, remaining);
    if (read.kind === "eof") {
      boundaryConfirmed = true;
      break;
    }
    if (read.kind === "timeout") break;
    if (read.kind === "message") {
      const msg = read.msg;
      if (msg.id !== undefined && msg.method) {
        await handleServerRequest(msg, true, true);
        continue;
      }
      if (isForeignCodexMessage(msg.params, threadId, activeTurnId)) continue;
      if (msg.method === "turn/completed" || msg.method === "thread/closed") {
        boundaryConfirmed = true;
        break;
      }
      if (msg.method === "error" && msg.params?.willRetry !== true) {
        boundaryConfirmed = true;
        break;
      }
    }
  }
  return boundaryConfirmed;
}

export async function handleCodexServerRequest(params: {
  rpc: CodexRpcClient;
  pendingInputs: PendingInputTracker;
  msg: JsonRpcMessage;
  allow: boolean;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<void> {
  const { rpc, pendingInputs, msg, allow, pushEvent } = params;
  if (msg.id === undefined || !msg.method) return;
  const safeRespond = async (id: string | number, result: Record<string, unknown>) => {
    try {
      await rpc.respond(id, result);
    } catch {
      // ignore if process exited
    }
  };
  const approvalResp = buildCodexApprovalResponse(msg.method, msg.params, allow);
  if (approvalResp) {
    await safeRespond(msg.id, approvalResp);
    return;
  }
  if (msg.method === "item/tool/requestUserInput") {
    if (!allow) {
      await safeRespond(msg.id, { answers: {} });
      return;
    }
    for (const request of pendingInputs.enqueue(msg.id, msg.params ?? {})) {
      pushEvent({ type: "input_request", request });
    }
    return;
  }
  await safeRespond(msg.id, {});
}
