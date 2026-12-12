import { BackgroundTaskStopRejectedError, BackgroundTaskTimeoutError } from "@agentx/plugin-sdk";
import { asRecord, str } from "./task-paths.ts";

const MAX_TIMED_OUT_STOPS = 64;

interface PendingStop {
  requestId: string;
  taskId: string;
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

export type StopControlOutcome =
  | { kind: "ignored" }
  | { kind: "rejected" }
  | { kind: "confirmed"; taskId: string; resolve: () => void };

/**
 * Tracks in-flight and recently timed-out `control_request(stop_task)` calls so that:
 * - rejected or timed-out stops never optimistically hide a running task;
 * - late `control_response(success)` still reconciles a timed-out stop;
 * - terminal task events arriving before `control_response` settle the stop idempotently.
 */
export class PendingStopTracker {
  private readonly pendingStops = new Map<string, PendingStop>();
  private readonly timedOutStops = new Map<string, string>();

  begin(requestId: string, taskId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new BackgroundTaskTimeoutError("Stop background task aborted"),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const pending = this.pendingStops.get(requestId);
        if (!pending) return;
        this.pendingStops.delete(requestId);
        pending.cleanup();
        this.recordTimedOut(requestId, taskId);
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new BackgroundTaskTimeoutError("Stop background task timed out"),
        );
      };
      this.pendingStops.set(requestId, {
        requestId,
        taskId,
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  cancel(requestId: string): void {
    const pending = this.pendingStops.get(requestId);
    if (!pending) return;
    this.pendingStops.delete(requestId);
    pending.cleanup();
  }

  resolveForTask(taskId: string): void {
    for (const [reqId, pending] of Array.from(this.pendingStops.entries())) {
      if (pending.taskId === taskId) {
        this.pendingStops.delete(reqId);
        pending.cleanup();
        pending.resolve();
      }
    }
    for (const [reqId, tid] of Array.from(this.timedOutStops.entries())) {
      if (tid === taskId) this.timedOutStops.delete(reqId);
    }
  }

  resolveAllAndClear(): void {
    for (const [reqId, pending] of Array.from(this.pendingStops.entries())) {
      this.pendingStops.delete(reqId);
      pending.cleanup();
      pending.resolve();
    }
    this.timedOutStops.clear();
  }

  handleControlResponse(payload: Record<string, unknown>): StopControlOutcome {
    const resp = asRecord(payload.response);
    const requestId = str(resp, "request_id");
    if (!requestId) return { kind: "ignored" };

    const pending = this.pendingStops.get(requestId);
    const lateTaskId = pending ? undefined : this.timedOutStops.get(requestId);
    if (!pending && !lateTaskId) return { kind: "ignored" };

    const subtype = str(resp, "subtype").toLowerCase();
    const inner = asRecord(resp?.response);
    const innerBehavior = str(inner, "behavior").toLowerCase();
    const denied =
      subtype === "error" || subtype === "deny" || subtype === "denied" || innerBehavior === "deny";
    const confirmed = !denied && subtype === "success";
    if (!denied && !confirmed) {
      // Unrecognized/incomplete control_response: keep waiting for explicit confirmation or timeout.
      return { kind: "ignored" };
    }

    if (pending) {
      this.pendingStops.delete(requestId);
      pending.cleanup();
    } else {
      this.timedOutStops.delete(requestId);
    }

    if (denied) {
      const errMsg =
        str(resp, "error") || str(inner, "message") || "Claude rejected stop_task request";
      pending?.reject(new BackgroundTaskStopRejectedError(errMsg));
      return { kind: "rejected" };
    }

    return {
      kind: "confirmed",
      taskId: pending?.taskId ?? lateTaskId ?? "",
      resolve: () => pending?.resolve(),
    };
  }

  private recordTimedOut(requestId: string, taskId: string): void {
    if (this.timedOutStops.size >= MAX_TIMED_OUT_STOPS) {
      const oldest = this.timedOutStops.keys().next().value;
      if (oldest !== undefined) this.timedOutStops.delete(oldest);
    }
    this.timedOutStops.set(requestId, taskId);
  }
}
