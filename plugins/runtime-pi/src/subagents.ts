import type { ProcessItem } from "@agentx/plugin-sdk";
import { arrVal, boolVal, mapVal, numVal, type PiRecord, strVal } from "./model.ts";

const SUBAGENT_TOOL_NAME = "subagent";

interface SubagentRun {
  lastToolEnd: Map<number, number>;
}

/**
 * Turns pi-subagents `subagent` tool executions into `subagent_started` /
 * `subagent_completed` items and surfaces foreground child tool activity from
 * `tool_execution_update` partial results as nested items.
 */
export class PiSubagentTracker {
  private readonly runs = new Map<string, SubagentRun>();

  started(rec: PiRecord): ProcessItem[] {
    if (strVal(rec, "toolName") !== SUBAGENT_TOOL_NAME || strVal(rec, "parentToolCallId") !== "") {
      return [];
    }
    const callId = strVal(rec, "toolCallId");
    if (!callId || this.runs.has(callId)) return [];
    this.runs.set(callId, { lastToolEnd: new Map() });
    return [{ type: "subagent_started", toolCallId: callId }];
  }

  updated(rec: PiRecord): ProcessItem[] {
    const callId = strVal(rec, "toolCallId");
    const run = this.runs.get(callId);
    if (!run) return [];
    const details = mapVal(mapVal(rec, "partialResult"), "details");
    const items: ProcessItem[] = [];
    for (const raw of arrVal(details, "progress")) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      items.push(...this.childToolItems(run, callId, raw as PiRecord));
    }
    return items;
  }

  ended(rec: PiRecord): ProcessItem[] {
    const callId = strVal(rec, "toolCallId");
    if (!this.runs.has(callId)) return [];
    this.runs.delete(callId);
    let status = "completed";
    if (boolVal(rec, "isError")) {
      status = "failed";
    } else {
      const details = mapVal(mapVal(rec, "result"), "details");
      for (const raw of arrVal(details, "results")) {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
        const result = raw as PiRecord;
        if ((numVal(result, "exitCode") ?? 0) !== 0 || strVal(result, "error") !== "") {
          status = "failed";
          break;
        }
        if (boolVal(result, "stopped") || boolVal(result, "interrupted")) {
          status = "stopped";
        }
      }
    }
    return [{ type: "subagent_completed", toolCallId: callId, status }];
  }

  private childToolItems(run: SubagentRun, callId: string, progress: PiRecord): ProcessItem[] {
    const index = numVal(progress, "index") ?? 0;
    const prevEnd = run.lastToolEnd.get(index) ?? 0;
    const fresh: Array<{ tool: string; args: string; endMs: number }> = [];

    for (const raw of arrVal(progress, "recentTools")) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const entry = raw as PiRecord;
      const endMs = numVal(entry, "endMs") ?? 0;
      if (endMs <= prevEnd) continue;
      fresh.push({
        tool: strVal(entry, "tool"),
        args: strVal(entry, "args"),
        endMs,
      });
    }
    if (fresh.length === 0) return [];
    fresh.sort((a, b) => a.endMs - b.endMs);

    const agent = strVal(progress, "agent");
    const items: ProcessItem[] = [];
    for (const tool of fresh) {
      if (tool.endMs > (run.lastToolEnd.get(index) ?? 0)) {
        run.lastToolEnd.set(index, tool.endMs);
      }
      items.push({
        type: "tool_call",
        toolName: tool.tool,
        toolCallId: `${callId}/${index}/${tool.endMs}`,
        status: "completed",
        input: tool.args ? { args: tool.args } : undefined,
        raw: { agent, tool: tool.tool, args: tool.args, endMs: tool.endMs },
        parentToolCallId: callId,
      });
    }
    return items;
  }
}
