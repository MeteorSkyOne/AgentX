import type { ContextUsage, ProcessItem, RuntimeEvent } from "@agentx/plugin-sdk";
import { completeClaudeContextUsage } from "./context.ts";
import { ClaudeProgressTracker } from "./progress.ts";
import type { ClaudeTextBlock } from "./stream-parse.ts";
import { ClaudeBackgroundTracker, subagentSignalItems } from "./tracker.ts";

function processBreak(count: number): string {
  return `\n\n<!-- process-break:${count} -->\n\n`;
}

function sameNormalizedText(left: string, right: string): boolean {
  return left.trim().split(/\s+/).join(" ") === right.trim().split(/\s+/).join(" ");
}

type CompletedEvent = Extract<RuntimeEvent, { type: "completed" }>;

export class ClaudeTurnState {
  readonly background = new ClaudeBackgroundTracker();
  readonly progress = new ClaudeProgressTracker();
  readonly openTools = new Set<string>();

  sawAssistantOutput = false;
  lastContext?: ContextUsage;

  private textBuf = "";
  private firstTextOffset?: number;
  private lastThinkingText = "";
  private processItemCount = 0;

  get accumulatedText(): string {
    return this.textBuf;
  }

  handleSystemPayload(payload: Record<string, unknown>): RuntimeEvent[] {
    const outcome = this.background.trackSystemMessage(payload);
    const items = subagentSignalItems(outcome);
    if (items.length === 0) return [];
    this.processItemCount += items.length;
    return [{ type: "delta", text: "", process: items }];
  }

  handleAssistantOrUserDelta(params: {
    event: Extract<RuntimeEvent, { type: "delta" }>;
    textBlocks?: ClaudeTextBlock[];
    parentToolUseId?: string;
    assistantContext?: ContextUsage;
  }): RuntimeEvent | null {
    const { parentToolUseId, assistantContext } = params;
    let { text, thinking = "", process = [] } = params.event;

    if (parentToolUseId) {
      const nestedProcess = process.map((item) => ({
        ...item,
        parentToolCallId: parentToolUseId,
      }));
      this.processItemCount += nestedProcess.length;
      if (!thinking && nestedProcess.length === 0) return null;
      return {
        type: "delta",
        text: "",
        ...(thinking ? { thinking } : {}),
        ...(nestedProcess.length > 0 ? { process: nestedProcess } : {}),
      };
    }

    if (assistantContext) {
      this.lastContext = assistantContext;
    }

    if (thinking && thinking === this.lastThinkingText) {
      thinking = "";
      process = process.filter((item) => item.type !== "thinking");
    }
    if (thinking) {
      this.lastThinkingText = thinking;
    }

    // A single Claude content array may contain text, tools, then more text.
    // Offsets are relative to the start of this array, before filtering for display.
    const blocks = params.textBlocks ?? [{ text, processOffset: 0 }];
    text = "";
    for (const block of blocks) {
      if (!block.text.trim()) continue;
      const at = this.processItemCount + block.processOffset;
      if (!this.textBuf && !text) this.firstTextOffset = at;
      if (this.textBuf || text) text += at ? processBreak(at) : "\n\n";
      text += block.text;
    }
    this.processItemCount += process.length;
    this.textBuf += text;
    // Without an initial anchor the renderer puts ALL work above a lone paragraph.
    const anchor = this.firstTextOffset;
    const clearText = anchor !== undefined && this.processItemCount > anchor;
    if (clearText) {
      this.textBuf = processBreak(anchor) + this.textBuf;
      text = this.textBuf;
      this.firstTextOffset = undefined;
    }

    this.trackProcess(process);
    if (text || thinking || process.length > 0) {
      this.sawAssistantOutput = true;
    }
    if (!text && !thinking && process.length === 0) return null;
    return {
      type: "delta",
      text,
      ...(clearText ? { clearText: true } : {}),
      ...(thinking ? { thinking } : {}),
      ...(process.length > 0 ? { process } : {}),
    };
  }

  completeTurn(ev: CompletedEvent, rawResult?: Record<string, unknown>): RuntimeEvent[] {
    const out: RuntimeEvent[] = [];
    const finishedGoal = this.progress.finish();
    if (finishedGoal) {
      out.push({ type: "delta", text: "", goal: finishedGoal });
    }
    const context = rawResult
      ? completeClaudeContextUsage(this.lastContext, rawResult)
      : this.lastContext;
    const completed: CompletedEvent = context
      ? { ...ev, usage: { ...(ev.usage ?? {}), context } }
      : { ...ev };
    completed.text = this.reconcileCompletionText(completed.text);
    this.background.noteResult();
    out.push(completed);
    return out;
  }

  finalizeEof(): CompletedEvent {
    const out: CompletedEvent = { type: "completed" };
    const text = this.reconcileCompletionText(undefined);
    if (text) out.text = text;
    if (this.lastContext) out.usage = { context: this.lastContext };
    return out;
  }

  private reconcileCompletionText(resultText: string | undefined): string | undefined {
    const accumulated = this.textBuf.trim();
    const result = (resultText ?? "").trim();
    if (accumulated && result && !sameNormalizedText(accumulated, result)) {
      if (accumulated.includes(result)) {
        return accumulated;
      }
      return accumulated + processBreak(this.processItemCount) + result;
    }
    if (accumulated) {
      return accumulated;
    }
    return resultText;
  }

  private trackProcess(process: ProcessItem[]): void {
    for (const item of process) {
      if (item.type === "tool_call") {
        if (item.toolCallId) this.openTools.add(item.toolCallId);
      } else if (item.type === "tool_result") {
        if (item.toolCallId) this.openTools.delete(item.toolCallId);
      }
    }
  }
}
