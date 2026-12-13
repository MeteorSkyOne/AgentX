import type { ProcessItem } from "@agentx/protocol";

/**
 * Minimum intra-step streaming span required to use `(stepEnd - stepFirstStream)`
 * as that step's active generation duration. Shorter spans indicate batched or
 * tiny single-chunk delivery where prefill + decode completed before the chunk
 * arrived, so the full step duration from `stepStart` is used instead.
 */
export const MIN_STREAM_GENERATION_WINDOW_MS = 250;

export interface TurnDeltaObservation {
  text?: string;
  thinking?: string;
  process?: readonly ProcessItem[];
  clearText?: boolean;
  hasPlan?: boolean;
}

/**
 * Tracks TTFT and active LLM generation time across multi-step agent turns,
 * excluding local main-agent tool execution, user input / permission waits,
 * and post-reply listener overhead (ported from v1 `runtime/timing.go`).
 */
export class TurnTimer {
  private readonly startedAt: number;
  private firstTokenAtMs: number | null = null;
  private stepStartedAt: number | null;
  private stepFirstOutputAt: number | null = null;
  private stepFirstStreamAt: number | null = null;
  private accumulatedMs = 0;
  private readonly openTools = new Set<string>();
  private anonTools = 0;
  private readonly openInputs = new Set<string>();
  private anonInputs = 0;
  private finished = false;

  constructor(startedAt: number) {
    this.startedAt = startedAt;
    this.stepStartedAt = startedAt;
  }

  get firstTokenAt(): number | null {
    return this.firstTokenAtMs;
  }

  get generationDurationMs(): number {
    return this.accumulatedMs;
  }

  observeStreamAt(now: number): void {
    if (this.finished) return;
    if (this.firstTokenAtMs === null) {
      this.firstTokenAtMs = now;
    }
    this.ensureActiveStepForOutput(now);
    if (this.stepFirstOutputAt === null) {
      this.stepFirstOutputAt = now;
    }
    if (this.stepFirstStreamAt === null) {
      this.stepFirstStreamAt = now;
    }
  }

  observeOutputAt(now: number): void {
    if (this.finished) return;
    if (this.firstTokenAtMs === null) {
      this.firstTokenAtMs = now;
    }
    this.ensureActiveStepForOutput(now);
    if (this.stepFirstOutputAt === null) {
      this.stepFirstOutputAt = now;
    }
  }

  /**
   * Records a plan/progress update without clearing active tool or input waits.
   * Standalone plan updates while unpaused still establish TTFT and mark step output.
   */
  observePlanAt(now: number): void {
    if (this.finished) return;
    if (this.firstTokenAtMs === null) {
      this.firstTokenAtMs = now;
    }
    if (this.isPaused()) {
      return;
    }
    if (this.stepStartedAt === null) {
      this.stepStartedAt = now;
    }
    if (this.stepFirstOutputAt === null) {
      this.stepFirstOutputAt = now;
    }
  }

  toolStartedAt(toolCallId: string, now: number): void {
    if (this.finished) return;
    if (this.firstTokenAtMs === null) {
      this.firstTokenAtMs = now;
    }
    if (this.stepStartedAt !== null) {
      if (this.stepFirstOutputAt === null) {
        this.stepFirstOutputAt = now;
      }
      this.closeStep(now);
    }
    const id = toolCallId.trim();
    if (id !== "") {
      this.openTools.add(id);
    } else {
      this.anonTools += 1;
    }
  }

  toolCompletedAt(toolCallId: string, now: number): void {
    if (this.finished) return;
    const id = toolCallId.trim();
    let wasOpen = false;
    if (id !== "") {
      wasOpen = this.openTools.delete(id);
    } else if (this.anonTools > 0) {
      wasOpen = true;
      this.anonTools -= 1;
    }
    if (!wasOpen) {
      if (this.firstTokenAtMs === null) {
        this.firstTokenAtMs = now;
      }
      if (this.stepStartedAt !== null) {
        if (this.stepFirstOutputAt === null) {
          this.stepFirstOutputAt = now;
        }
        this.closeStep(now);
      }
    }
    if (!this.isPaused() && this.stepStartedAt === null) {
      this.stepStartedAt = now;
    }
  }

  inputWaitStartedAt(now: number, questionId = ""): void {
    if (this.finished) return;
    if (this.firstTokenAtMs === null) {
      this.firstTokenAtMs = now;
    }
    if (this.stepStartedAt !== null) {
      if (this.stepFirstOutputAt === null) {
        this.stepFirstOutputAt = now;
      }
      this.closeStep(now);
    }
    const id = questionId.trim();
    if (id !== "") {
      this.openInputs.add(id);
    } else {
      this.anonInputs += 1;
    }
  }

  inputWaitCompletedAt(now: number, questionId = ""): void {
    if (this.finished) return;
    const id = questionId.trim();
    if (id !== "") {
      this.openInputs.delete(id);
    } else if (this.anonInputs > 0) {
      this.anonInputs -= 1;
    } else if (this.openInputs.size > 0) {
      this.openInputs.clear();
    }
    if (!this.isPaused() && this.stepStartedAt === null) {
      this.stepStartedAt = now;
    }
  }

  observeDelta(obs: TurnDeltaObservation, now: number): void {
    if (this.finished) return;
    const process = obs.process ?? [];
    const subagentOnly = isSubagentOnlyProcess(process);
    if (obs.hasPlan) {
      this.observePlanAt(now);
    }
    if (!subagentOnly && !obs.clearText && (obs.thinking ?? "").trim() !== "") {
      this.observeOutputAt(now);
    }
    if ((obs.text ?? "").trim() !== "") {
      this.observeStreamAt(now);
    }
    for (const item of process) {
      if ((item.parentToolCallId ?? "").trim() !== "") {
        continue;
      }
      switch (item.type) {
        case "thinking":
          if (!obs.clearText && (item.text ?? "").trim() !== "") {
            this.observeOutputAt(now);
          }
          break;
        case "tool_call":
          if (isTerminalToolProcessStatus(item.status ?? "")) {
            this.toolCompletedAt(item.toolCallId ?? "", now);
          } else {
            this.toolStartedAt(item.toolCallId ?? "", now);
          }
          break;
        case "tool_result":
          this.toolCompletedAt(item.toolCallId ?? "", now);
          break;
      }
    }
  }

  observeCompleted(body: string, hasPlan: boolean, completedAt: number): number {
    if (!this.finished && (body.trim() !== "" || hasPlan)) {
      this.observeOutputAt(completedAt);
    }
    return this.finishAt(completedAt);
  }

  finishAt(completedAt: number): number {
    if (!this.finished) {
      this.closeStep(completedAt);
      this.finished = true;
    }
    return this.accumulatedMs;
  }

  get startTime(): number {
    return this.startedAt;
  }

  private isPaused(): boolean {
    return (
      this.openTools.size > 0 ||
      this.anonTools > 0 ||
      this.openInputs.size > 0 ||
      this.anonInputs > 0
    );
  }

  private ensureActiveStepForOutput(now: number): void {
    if (this.isPaused()) {
      this.openTools.clear();
      this.anonTools = 0;
      this.openInputs.clear();
      this.anonInputs = 0;
    }
    if (this.stepStartedAt === null) {
      this.stepStartedAt = now;
    }
  }

  private closeStep(endAt: number): void {
    if (this.stepStartedAt === null) return;
    if (this.stepFirstOutputAt !== null) {
      const stepTotal = Math.max(0, endAt - this.stepStartedAt);
      const streamed =
        this.stepFirstStreamAt !== null ? Math.max(0, endAt - this.stepFirstStreamAt) : 0;
      if (streamed >= MIN_STREAM_GENERATION_WINDOW_MS) {
        this.accumulatedMs += streamed;
      } else {
        this.accumulatedMs += stepTotal;
      }
    }
    this.stepStartedAt = null;
    this.stepFirstOutputAt = null;
    this.stepFirstStreamAt = null;
  }
}

export function isSubagentOnlyProcess(items: readonly ProcessItem[]): boolean {
  if (items.length === 0) return false;
  for (const item of items) {
    if ((item.parentToolCallId ?? "").trim() === "") {
      return false;
    }
  }
  return true;
}

export function isTerminalToolProcessStatus(status: string): boolean {
  switch (status.trim().toLowerCase()) {
    case "completed":
    case "failed":
    case "error":
    case "canceled":
    case "cancelled":
      return true;
    default:
      return false;
  }
}
