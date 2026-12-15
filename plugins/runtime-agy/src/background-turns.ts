import type {
  ContextUsage,
  ManagedProcess,
  ProcessItem,
  RuntimeEvent,
  RuntimeUsage,
  StartSessionRequest,
} from "@agentx/plugin-sdk";
import type { AgyRecord } from "./model.ts";
import type { AgyPermissionTracker } from "./permissions.ts";
import { effectiveAgySkipPermissions } from "./protocol.ts";
import type { AgyRpcClient } from "./rpc.ts";
import {
  type AgyTranscriptStep,
  extractSpawnedSubagentIds,
  normalizeTranscriptToolArgs,
} from "./tasks-parse.ts";
import { buildAgyUsage } from "./updates.ts";

export const DEFAULT_AGY_BG_CLAIM_TIMEOUT_MS = 30_000;
export const DEFAULT_AGY_BG_IDLE_TIMEOUT_MS = 5 * 60_000;

export function startsAgyBackgroundTurn(step: AgyTranscriptStep): boolean {
  if (step.type === "SYSTEM_MESSAGE") {
    return !(step.content ?? "").includes("priority=MESSAGE_PRIORITY_LOW");
  }
  return step.type === "PLANNER_RESPONSE";
}

export function isTerminalAgyBackgroundStep(step: AgyTranscriptStep): boolean {
  if (step.type !== "PLANNER_RESPONSE") return false;
  return !step.tool_calls || step.tool_calls.length === 0;
}

export class AgyBgTurnStream {
  private steps: AgyTranscriptStep[] = [];
  private waiter: (() => void) | null = null;
  private inputClosed = false;

  push(step: AgyTranscriptStep): boolean {
    if (this.inputClosed) return false;
    this.steps.push(step);
    if (isTerminalAgyBackgroundStep(step)) {
      this.inputClosed = true;
    }
    this.wake();
    return true;
  }

  get isClosed(): boolean {
    return this.inputClosed;
  }

  closeInput(): void {
    if (this.inputClosed) return;
    this.inputClosed = true;
    this.wake();
  }

  drain(): { steps: AgyTranscriptStep[]; closed: boolean } {
    const steps = this.steps;
    this.steps = [];
    return { steps, closed: this.inputClosed && this.steps.length === 0 };
  }

  waitForUpdate(timeoutMs: number, signal?: AbortSignal): Promise<"wake" | "timeout" | "aborted"> {
    if (this.steps.length > 0 || this.inputClosed) return Promise.resolve("wake");
    if (signal?.aborted) return Promise.resolve("aborted");

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (outcome: "wake" | "timeout" | "aborted") => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (this.waiter === onWake) this.waiter = null;
        resolve(outcome);
      };

      const onWake = () => finish("wake");
      const onAbort = () => finish("aborted");

      this.waiter = onWake;
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish("timeout"), Math.max(1, timeoutMs));
      timer.unref?.();
    });
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }
}

interface TrackedBgCall {
  callId: string;
  name: string;
  input: unknown;
  isSubagent: boolean;
}

function cleanTranscriptToolOutput(content: string): string {
  const lines = content.split("\n");
  let idx = 0;
  while (idx < lines.length) {
    const trimmed = (lines[idx] ?? "").trim();
    if (trimmed.startsWith("Created At: ") || trimmed.startsWith("Completed At: ")) {
      idx += 1;
      continue;
    }
    break;
  }
  return lines.slice(idx).join("\n").trim();
}

function fmtStepCallId(stepIndex: number | undefined, idx: number, existing?: string): string {
  const trimmed = (existing ?? "").trim();
  if (trimmed) return trimmed;
  return `agy_bg_${stepIndex ?? 0}_${idx}`;
}

export interface RunAgyBackgroundTurnParams {
  managed: ManagedProcess;
  rpc: AgyRpcClient;
  req: StartSessionRequest;
  runtimeOptions: { permissionMode?: string };
  permissions: AgyPermissionTracker;
  stream: AgyBgTurnStream;
  activeSessionId: string;
  idleTimeoutMs?: number;
  signal: AbortSignal;
  isInterrupted: () => boolean;
  onFinishStream: () => void;
  releaseTurn: () => void;
  onKickPending: () => void;
  onPhaseChange: (phase: "idle" | "running") => void;
  pushEvent: (ev: RuntimeEvent) => void;
}

export async function runAgyBackgroundTurn(params: RunAgyBackgroundTurnParams): Promise<void> {
  const {
    managed,
    rpc,
    req,
    runtimeOptions,
    permissions,
    stream,
    activeSessionId,
    signal,
    isInterrupted,
    pushEvent,
  } = params;
  const idleTimeoutMs = params.idleTimeoutMs ?? DEFAULT_AGY_BG_IDLE_TIMEOUT_MS;
  const startedAtMs = Date.now();
  let lastActivityAt = startedAtMs;

  let finalText = "";
  let modelId = "";
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let hasTokens = false;
  const pendingCalls: TrackedBgCall[] = [];
  const contextUsage: ContextUsage | undefined = rpc.contextUsage();

  params.onPhaseChange("running");
  try {
    if (signal.aborted || isInterrupted()) {
      if (activeSessionId) {
        await rpc.notify("session/cancel", { sessionId: activeSessionId }).catch(() => {});
      }
      pushEvent({ type: "canceled" });
      return;
    }

    const processStep = (step: AgyTranscriptStep): boolean => {
      const stepType = (step.type ?? "").trim();
      if (stepType === "PLANNER_RESPONSE") {
        if (typeof step.model === "string" && step.model.trim()) {
          modelId = step.model.trim();
        }
        const inTok = step.input_tokens ?? 0;
        const cacheTok = step.cache_read_tokens ?? 0;
        const outTok = step.output_tokens ?? 0;
        if (inTok > 0 || cacheTok > 0 || outTok > 0) {
          hasTokens = true;
          inputTokens += inTok;
          cacheReadTokens += cacheTok;
          outputTokens += outTok;
        }

        const thought = (step.thinking ?? "").trim();
        if (thought) {
          pushEvent({
            type: "delta",
            text: "",
            thinking: thought,
            process: [{ type: "thinking", text: thought }],
          });
        }

        const toolCalls = step.tool_calls ?? [];
        if (toolCalls.length > 0) {
          const pre = (step.content ?? "").trim();
          if (pre) {
            pushEvent({
              type: "delta",
              text: "",
              thinking: pre,
              clearText: true,
              process: [{ type: "thinking", text: pre }],
            });
          }
          const items: ProcessItem[] = [];
          for (let i = 0; i < toolCalls.length; i += 1) {
            const tc = toolCalls[i];
            if (!tc) continue;
            const args = normalizeTranscriptToolArgs(tc.args);
            const callId = fmtStepCallId(step.step_index, i, tc.id);
            const name = tc.name ?? "";
            const isSubagent = name === "invoke_subagent";
            items.push({
              type: "tool_call",
              toolName: name,
              toolCallId: callId,
              status: "in_progress",
              input: args,
            });
            if (isSubagent) {
              items.push({ type: "subagent_started", toolCallId: callId });
            }
            pendingCalls.push({ callId, name, input: args, isSubagent });
          }
          if (items.length > 0) {
            pushEvent({ type: "delta", text: "", process: items });
          }
          return false;
        }

        const upperStatus = (step.status ?? "").trim().toUpperCase();
        if (upperStatus === "CANCELED" || upperStatus === "CANCELLED") {
          pushEvent({ type: "canceled" });
          return true;
        }
        if (upperStatus === "ERROR") {
          pushEvent({
            type: "failed",
            error: (step.content ?? "").trim() || "antigravity background turn failed",
          });
          return true;
        }

        if (step.content) {
          finalText += step.content;
          pushEvent({ type: "delta", text: step.content });
        }

        if (!modelId) {
          modelId = rpc.sessionState().currentModelId || req.model.trim();
        }
        let promptPayload: AgyRecord | undefined;
        if (hasTokens) {
          promptPayload = {
            usage: {
              inputTokens,
              cachedReadTokens: cacheReadTokens,
              outputTokens,
              totalTokens: inputTokens + cacheReadTokens + outputTokens,
            },
          };
        }
        const usage: RuntimeUsage | undefined = buildAgyUsage(
          promptPayload,
          modelId,
          Math.max(0, Date.now() - startedAtMs),
          contextUsage ?? rpc.contextUsage(),
        );
        pushEvent({ type: "completed", text: finalText, usage });
        return true;
      }

      if (stepType === "GENERIC" && pendingCalls.length > 0) {
        const call = pendingCalls.shift();
        if (!call) return false;
        const upper = (step.status ?? "").trim().toUpperCase();
        const normStatus =
          upper === "ERROR" || upper === "FAILED"
            ? "failed"
            : upper === "CANCELED" || upper === "CANCELLED"
              ? "canceled"
              : "completed";
        const output = cleanTranscriptToolOutput(step.content ?? "");
        const items: ProcessItem[] = [
          {
            type: "tool_result",
            toolName: call.name,
            toolCallId: call.callId,
            status: normStatus,
            input: call.input,
            output:
              output ||
              (extractSpawnedSubagentIds(step.content ?? "").length > 0 ? step.content : ""),
          },
        ];
        if (call.isSubagent) {
          items.push({
            type: "subagent_completed",
            toolCallId: call.callId,
            status: normStatus === "failed" ? "failed" : "completed",
          });
        }
        pushEvent({ type: "delta", text: "", process: items });
      }
      return false;
    };

    const pumpRpcPermissions = async (): Promise<void> => {
      for (const msg of rpc.drainPendingMessages()) {
        if (msg.method === "session/request_permission" && msg.idPresent && msg.id !== undefined) {
          lastActivityAt = Date.now();
          await permissions.handleRequest({
            reqId: msg.id,
            reqParams: msg.params,
            activeSessionId,
            allow: !signal.aborted && !isInterrupted(),
            autoApprove: effectiveAgySkipPermissions(req, runtimeOptions),
            rpc,
            pushEvent,
          });
        } else if (msg.idPresent && msg.id !== undefined) {
          await rpc.respondError(msg.id, -32601, `Method not found: ${msg.method}`).catch(() => {});
        }
      }
    };

    while (true) {
      await pumpRpcPermissions();
      const { steps, closed } = stream.drain();
      for (const step of steps) {
        lastActivityAt = Date.now();
        if (processStep(step)) return;
      }
      if (closed) {
        const detail = rpc.stderrText
          ? `agy acp exited: ${rpc.stderrText}`
          : "agy acp exited before completing background turn";
        pushEvent({ type: "failed", error: detail });
        return;
      }
      if (!managed.isAlive || rpc.isClosed) {
        pushEvent({ type: "failed", error: "agy acp exited before completing background turn" });
        return;
      }

      const elapsedIdle = Date.now() - lastActivityAt;
      const remaining = idleTimeoutMs - elapsedIdle;
      if (remaining <= 0) {
        pushEvent({
          type: "failed",
          error: "antigravity background turn timed out waiting for response",
        });
        return;
      }

      const pollSliceMs = Math.min(remaining, 100);
      const outcome = await stream.waitForUpdate(pollSliceMs, signal);
      if (outcome === "aborted" || signal.aborted || isInterrupted()) {
        if (activeSessionId) {
          await rpc.notify("session/cancel", { sessionId: activeSessionId }).catch(() => {});
        }
        await permissions.flushCancels(rpc);
        pushEvent({ type: "canceled" });
        return;
      }
    }
  } catch (err) {
    if (signal.aborted || isInterrupted()) {
      pushEvent({ type: "canceled" });
    } else {
      pushEvent({
        type: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    params.onPhaseChange("idle");
    permissions.clear();
    params.onFinishStream();
    params.releaseTurn();
    params.onKickPending();
  }
}

export function resolveAgyActiveSessionId(rpc: AgyRpcClient, monitorSessionId?: string): string {
  return rpc.sessionState().activeSessionId.trim() || (monitorSessionId ?? "").trim() || "";
}
