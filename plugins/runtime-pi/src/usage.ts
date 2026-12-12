import type { ContextUsage, RuntimeUsage } from "@agentx/plugin-sdk";
import { mapVal, numVal, type PiRecord, strVal } from "./model.ts";

/**
 * Accumulates token & cost usage across every assistant `message_end` emitted
 * within a single AgentX turn (pi reports usage per model call).
 */
export class PiUsageAccumulator {
  model = "";
  input = 0;
  output = 0;
  cacheRead = 0;
  cacheWrite = 0;
  reasoning = 0;
  total = 0;
  cost = 0;
  hasCost = false;
  seen = false;

  add(message: PiRecord | undefined): void {
    const usage = mapVal(message, "usage");
    if (!usage) return;

    const input = numVal(usage, "input") ?? 0;
    const output = numVal(usage, "output") ?? 0;
    const cacheRead = numVal(usage, "cacheRead") ?? 0;
    const cacheWrite = numVal(usage, "cacheWrite") ?? 0;
    const reasoning = numVal(usage, "reasoning") ?? 0;
    const explicitTotal = numVal(usage, "totalTokens");
    const total = explicitTotal ?? input + output + cacheRead + cacheWrite;

    // Ignore empty zero-token placeholder assistant records from aborted/errored attempts.
    if (
      total === 0 &&
      input === 0 &&
      output === 0 &&
      cacheRead === 0 &&
      cacheWrite === 0 &&
      strVal(message, "stopReason") === "error"
    ) {
      return;
    }

    this.seen = true;
    const model = strVal(message, "model");
    if (model) this.model = model;
    this.input += input;
    this.output += output;
    this.cacheRead += cacheRead;
    this.cacheWrite += cacheWrite;
    this.reasoning += reasoning;
    this.total += total;

    const costObj = mapVal(usage, "cost");
    const costTotal = numVal(costObj, "total");
    if (costTotal !== undefined) {
      this.cost += costTotal;
      this.hasCost = true;
    }
  }

  toRuntimeUsage(durationMs: number, context?: ContextUsage): RuntimeUsage | undefined {
    if (!this.seen && !context) return undefined;
    const out: RuntimeUsage = {
      model: this.model || context?.model || undefined,
      context,
    };
    if (this.seen) {
      out.inputTokens = Math.round(this.input);
      out.outputTokens = Math.round(this.output);
      out.cachedInputTokens = Math.round(this.cacheRead);
      out.cacheReadInputTokens = Math.round(this.cacheRead);
      out.cacheCreationInputTokens = Math.round(this.cacheWrite);
      out.totalTokens = Math.round(this.total);
      if (this.reasoning > 0) {
        out.reasoningOutputTokens = Math.round(this.reasoning);
      }
      if (this.hasCost) {
        out.totalCostUsd = this.cost;
      }
    }
    if (durationMs > 0) {
      out.durationMs = Math.round(durationMs);
    }
    return out;
  }
}

export function contextUsageFromStats(
  stats: PiRecord | undefined,
  model: string,
): ContextUsage | undefined {
  const ctxUsage = mapVal(stats, "contextUsage");
  if (!ctxUsage) return undefined;
  const totalTokens = numVal(ctxUsage, "tokens");
  const contextWindowTokens = numVal(ctxUsage, "contextWindow");
  let usedPercent = numVal(ctxUsage, "percent");
  if (
    usedPercent === undefined &&
    totalTokens !== undefined &&
    contextWindowTokens !== undefined &&
    contextWindowTokens > 0
  ) {
    usedPercent = (totalTokens / contextWindowTokens) * 100;
  }
  return {
    totalTokens: totalTokens !== undefined ? Math.round(totalTokens) : undefined,
    contextWindowTokens:
      contextWindowTokens !== undefined ? Math.round(contextWindowTokens) : undefined,
    usedPercent,
    model: model || undefined,
    source: "get_session_stats",
  };
}
