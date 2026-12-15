import type { AgentGoal, RuntimeEvent, RuntimeInput, RuntimeUsage } from "@agentx/plugin-sdk";
import {
  applyCodexNotification,
  createTurnNotificationState,
  type TurnNotificationState,
} from "./notifications.ts";
import {
  extractTurnError,
  isForeignCodexMessage,
  parseGoalState,
  parseTurnUsage,
  strField,
} from "./protocol.ts";
import type { CodexRpcClient, JsonRpcMessage } from "./rpc.ts";

export type ParsedCodexGoalPrompt = { kind: "clear" } | { kind: "set"; objective: string } | null;

export function parseCodexGoalPrompt(prompt: string): ParsedCodexGoalPrompt {
  const trimmed = prompt.trim();
  const lower = trimmed.toLowerCase();
  if (lower !== "/goal" && !lower.startsWith("/goal ")) {
    return null;
  }
  const args = trimmed.slice("/goal".length).trim();
  if (!args) return null;
  if (args.toLowerCase() === "clear") {
    return { kind: "clear" };
  }
  return { kind: "set", objective: args };
}

const TERMINAL_GOAL_STATUSES = new Set([
  "completed",
  "complete",
  "achieved",
  "done",
  "succeeded",
  "success",
  "failed",
  "failure",
  "errored",
  "abandoned",
  "cancelled",
  "canceled",
  "stopped",
  "paused",
  "blocked",
  "usagelimited",
  "budgetlimited",
  "expired",
  "timedout",
]);

export function isTerminalCodexGoalStatus(status: string): boolean {
  const norm = status
    .trim()
    .toLowerCase()
    .replace(/[_-\s]+/g, "");
  return TERMINAL_GOAL_STATUSES.has(norm);
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

export function extractCodexGoalStatus(params: Record<string, unknown> | undefined): string {
  if (!params) return "";
  for (const key of ["status", "state"]) {
    const val = params[key];
    if (typeof val === "string" && val) return val;
    const nested = asRecord(val);
    if (nested) {
      for (const inner of ["state", "status", "type", "kind"]) {
        const s = strField(nested, inner);
        if (s) return s;
      }
    }
  }
  for (const key of ["goal", "threadGoal", "thread_goal"]) {
    const nested = asRecord(params[key]);
    if (nested) {
      const s = extractCodexGoalStatus(nested);
      if (s) return s;
    }
  }
  return "";
}

function addOpt(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

export function mergeCodexGoalUsage(
  acc: RuntimeUsage | undefined,
  next: RuntimeUsage | undefined,
): RuntimeUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  return {
    ...acc,
    model: next.model || acc.model,
    inputTokens: addOpt(acc.inputTokens, next.inputTokens),
    outputTokens: addOpt(acc.outputTokens, next.outputTokens),
    cachedInputTokens: addOpt(acc.cachedInputTokens, next.cachedInputTokens),
    reasoningOutputTokens: addOpt(acc.reasoningOutputTokens, next.reasoningOutputTokens),
    totalTokens: addOpt(acc.totalTokens, next.totalTokens),
    context: next.context ?? acc.context,
  };
}

function isGoalActivityMethod(method: string | undefined): boolean {
  return Boolean(method && (method === "turn/started" || method.startsWith("item/")));
}

function joinTurnStateText(state: TurnNotificationState): string {
  let pending = "";
  for (const text of state.pendingAgentItems.values()) pending += text;
  for (const text of state.pendingPlanItems.values()) pending += text;
  return (state.completedPlanText || state.accumulatedText + pending).trim();
}

export async function runCodexGoalTurn(params: {
  rpc: CodexRpcClient;
  threadId: string;
  resolvedModel: string;
  objective: string;
  input: RuntimeInput;
  signal: AbortSignal;
  graceMs: number;
  getActiveTurnId: () => string;
  setActiveTurnId: (id: string) => void;
  getLastGoal: () => AgentGoal | null;
  setLastGoal: (goal: AgentGoal | null) => void;
  isInterruptSent: () => boolean;
  startTurn: (input: RuntimeInput) => Promise<void>;
  handleServerRequest: (msg: JsonRpcMessage, foreign: boolean, aborted: boolean) => Promise<void>;
  cancelActiveTurn: (turnStartSent: boolean) => Promise<void>;
  pushEvent: (ev: RuntimeEvent) => void;
}): Promise<void> {
  const {
    rpc,
    threadId,
    resolvedModel,
    objective,
    input,
    signal,
    graceMs,
    getActiveTurnId,
    setActiveTurnId,
    getLastGoal,
    setLastGoal,
    isInterruptSent,
    startTurn,
    handleServerRequest,
    cancelActiveTurn,
    pushEvent,
  } = params;

  const setRes = await rpc.call("thread/goal/set", { threadId, objective }, signal);
  const initialGoal =
    parseGoalState(asRecord(setRes.goal)) ??
    parseGoalState(asRecord(setRes.threadGoal)) ??
    parseGoalState(setRes);
  if (initialGoal) {
    setLastGoal(initialGoal);
    pushEvent({ type: "delta", text: "", goal: initialGoal });
  }

  let turnStartSent = false;
  let goalDone = false;
  let turnActive = true;
  let transcript = "";
  let processCount = 0;
  let accUsage: RuntimeUsage | undefined;
  let idleDeadline: number | null = null;
  let notifState = createTurnNotificationState(
    getLastGoal(),
    resolvedModel,
    rpc.getThreadTokenTotals(threadId),
  );

  const flushTurn = (usage?: RuntimeUsage): void => {
    accUsage = mergeCodexGoalUsage(accUsage, usage ?? notifState.lastUsage);
    const text = joinTurnStateText(notifState);
    notifState = createTurnNotificationState(
      getLastGoal(),
      resolvedModel,
      rpc.getThreadTokenTotals(threadId),
    );
    if (!text) return;
    const chunk = `\n\n<!-- process-break:${processCount} -->\n\n${text}`;
    transcript += chunk;
    pushEvent({ type: "delta", text: chunk });
  };

  try {
    turnStartSent = true;
    await startTurn({
      prompt: objective,
      context: input.context,
      attachments: input.attachments,
    });
    if (signal.aborted || isInterruptSent()) {
      await cancelActiveTurn(turnStartSent);
      return;
    }

    while (true) {
      const timeoutMs = idleDeadline !== null ? Math.max(0, idleDeadline - Date.now()) : undefined;
      const read = await rpc.nextNotification(signal, timeoutMs);
      if (read.kind === "aborted") {
        await cancelActiveTurn(turnStartSent);
        return;
      }
      if (read.kind === "timeout") {
        flushTurn();
        pushEvent({
          type: "completed",
          text: transcript,
          usage: accUsage,
          goal: getLastGoal() ?? undefined,
        });
        return;
      }
      if (read.kind === "eof") {
        flushTurn();
        if (signal.aborted || isInterruptSent()) {
          pushEvent({ type: "canceled" });
        } else if (transcript) {
          pushEvent({
            type: "completed",
            text: transcript,
            usage: accUsage,
            goal: getLastGoal() ?? undefined,
          });
        } else {
          const detail = rpc.stderrText
            ? `codex app-server exited: ${rpc.stderrText}`
            : "codex app-server exited before completing goal";
          pushEvent({ type: "failed", error: detail });
        }
        return;
      }

      const msg = read.msg;
      if (signal.aborted || isInterruptSent()) {
        if (msg.id !== undefined && msg.method) {
          await handleServerRequest(msg, true, true);
        }
        const isBoundary =
          !isForeignCodexMessage(msg.params, threadId, getActiveTurnId()) &&
          (msg.method === "turn/completed" ||
            msg.method === "thread/closed" ||
            (msg.method === "error" && msg.params?.willRetry !== true));
        if (isBoundary) {
          pushEvent({ type: "canceled" });
          return;
        }
        await cancelActiveTurn(turnStartSent);
        return;
      }

      const foreign = isForeignCodexMessage(msg.params, threadId, "");
      if (msg.id !== undefined && msg.method) {
        await handleServerRequest(msg, foreign, signal.aborted);
        continue;
      }
      if (foreign) continue;

      if (isGoalActivityMethod(msg.method)) {
        turnActive = true;
        idleDeadline = null;
      }

      const msgParams = msg.params ?? {};
      if (msg.method === "turn/completed") {
        turnActive = false;
        setActiveTurnId("");
        const turn = asRecord(msgParams.turn);
        const status = strField(turn, "status") || strField(msgParams, "status");
        const usage = parseTurnUsage(msgParams) ?? notifState.lastUsage;
        flushTurn(usage);
        if (status === "interrupted") {
          pushEvent({ type: "canceled" });
          return;
        }
        if (status === "failed") {
          pushEvent({ type: "failed", error: extractTurnError(msgParams) });
          return;
        }
        if (goalDone) {
          pushEvent({
            type: "completed",
            text: transcript,
            usage: accUsage,
            goal: getLastGoal() ?? undefined,
          });
          return;
        }
        idleDeadline = Date.now() + graceMs;
        continue;
      }

      if (msg.method === "thread/goal/updated") {
        const goal = parseGoalState(asRecord(msgParams.goal));
        if (goal) {
          setLastGoal(goal);
          notifState.lastGoal = goal;
          pushEvent({ type: "delta", text: "", goal });
        }
        const status = extractCodexGoalStatus(msgParams);
        if (isTerminalCodexGoalStatus(status)) {
          goalDone = true;
          if (!turnActive) {
            flushTurn();
            pushEvent({
              type: "completed",
              text: transcript,
              usage: accUsage,
              goal: getLastGoal() ?? undefined,
            });
            return;
          }
          idleDeadline = Date.now() + graceMs;
        }
        continue;
      }

      if (msg.method === "thread/goal/cleared") {
        const prev = getLastGoal();
        if (prev) {
          const cleared: AgentGoal = { ...prev, status: "cleared" };
          setLastGoal(cleared);
          notifState.lastGoal = cleared;
          pushEvent({ type: "delta", text: "", goal: cleared });
        }
        goalDone = true;
        if (!turnActive) {
          flushTurn();
          pushEvent({
            type: "completed",
            text: transcript,
            usage: accUsage,
            goal: getLastGoal() ?? undefined,
          });
          return;
        }
        idleDeadline = Date.now() + graceMs;
        continue;
      }

      if (msg.method === "thread/closed") {
        flushTurn();
        pushEvent(
          transcript
            ? {
                type: "completed",
                text: transcript,
                usage: accUsage,
                goal: getLastGoal() ?? undefined,
              }
            : { type: "failed", error: "codex thread closed" },
        );
        return;
      }

      const applied = applyCodexNotification(msg, notifState);
      setLastGoal(notifState.lastGoal);
      if (applied.latestThreadTotals) {
        rpc.setThreadTokenTotals(threadId, applied.latestThreadTotals);
      }
      if (applied.activeTurnId) setActiveTurnId(applied.activeTurnId);
      if (applied.clearActiveTurn && !getActiveTurnId()) setActiveTurnId("");
      for (const ev of applied.events) {
        if (ev.type === "delta" && ev.process?.length) {
          processCount += ev.process.length;
        }
        pushEvent(ev);
        if (ev.type === "failed") return;
      }
    }
  } finally {
    if (!goalDone && !rpc.isClosed && threadId) {
      await rpc.call("thread/goal/clear", { threadId }, undefined, 5_000).catch(() => {});
    }
  }
}
