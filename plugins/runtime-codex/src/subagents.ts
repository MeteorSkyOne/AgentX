import type { ProcessItem } from "@agentx/plugin-sdk";
import { normalizeCodexType, strField } from "./parsers.ts";

function isTerminalSubagentStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "errored" ||
    status === "interrupted" ||
    status === "shutdown" ||
    status === "notfound"
  );
}

function subagentSignalStatus(status: string): string {
  if (status === "errored" || status === "notfound") return "failed";
  if (status === "interrupted" || status === "shutdown") return "stopped";
  return status;
}

/**
 * Turns Codex's `collabAgentToolCall` (`spawnAgent`, `wait`, ...) and `subAgentActivity`
 * items into `subagent_started` / `subagent_completed` process signals.
 */
export class CodexSubagentTracker {
  private readonly spawnCalls = new Map<string, string>();
  private readonly announced = new Set<string>();
  private readonly finished = new Set<string>();

  signals(item: Record<string, unknown> | undefined): ProcessItem[] {
    if (!item) return [];
    const itemType = normalizeCodexType(strField(item, "type"));

    if (itemType === "collabagenttoolcall") {
      if (normalizeCodexType(strField(item, "tool")) === "spawnagent") {
        const callId = strField(item, "id");
        if (callId && Array.isArray(item.receiverThreadIds)) {
          for (const raw of item.receiverThreadIds) {
            if (typeof raw === "string" && raw) {
              this.spawnCalls.set(raw, callId);
            }
          }
        }
      }
      const states = item.agentsStates;
      if (typeof states !== "object" || states === null || Array.isArray(states)) {
        return [];
      }
      const out: ProcessItem[] = [];
      for (const [threadId, rawState] of Object.entries(states as Record<string, unknown>)) {
        if (typeof rawState !== "object" || rawState === null || Array.isArray(rawState)) {
          continue;
        }
        const status = normalizeCodexType(strField(rawState as Record<string, unknown>, "status"));
        const callId = this.spawnCalls.get(threadId) ?? "";
        if (status === "pendinginit" || status === "running") {
          this.appendStarted(out, callId);
        } else if (isTerminalSubagentStatus(status)) {
          this.appendCompleted(out, callId, subagentSignalStatus(status));
        }
      }
      return out;
    }

    if (itemType === "subagentactivity") {
      const threadId = strField(item, "agentThreadId");
      const kind = normalizeCodexType(strField(item, "kind"));
      if (kind === "started") {
        if (threadId && !this.spawnCalls.has(threadId)) {
          const callId = strField(item, "id");
          if (callId) this.spawnCalls.set(threadId, callId);
        }
        const out: ProcessItem[] = [];
        this.appendStarted(out, this.spawnCalls.get(threadId) ?? "");
        return out;
      }
      if (kind === "completed") {
        const out: ProcessItem[] = [];
        this.appendCompleted(out, this.spawnCalls.get(threadId) ?? "", "completed");
        return out;
      }
      if (kind === "interrupted") {
        const out: ProcessItem[] = [];
        this.appendCompleted(out, this.spawnCalls.get(threadId) ?? "", "stopped");
        return out;
      }
    }

    return [];
  }

  private appendStarted(out: ProcessItem[], callId: string): void {
    if (!callId || this.announced.has(callId) || this.finished.has(callId)) return;
    this.announced.add(callId);
    out.push({ type: "subagent_started", toolCallId: callId });
  }

  private appendCompleted(out: ProcessItem[], callId: string, status: string): void {
    if (!callId || this.finished.has(callId)) return;
    this.finished.add(callId);
    out.push({ type: "subagent_completed", toolCallId: callId, status });
  }
}
