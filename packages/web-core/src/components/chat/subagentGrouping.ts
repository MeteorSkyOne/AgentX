import type { ProcessItem } from "@agentx/protocol";

export interface ExtendedProcessItem extends ProcessItem {
  processIndex?: number;
  hasDetails?: boolean;
  result?: ExtendedProcessItem;
}

export type DisplayProcessItem = ExtendedProcessItem;

export interface DisplayProcessToolFragment {
  type: "tool_fragment";
  items: DisplayProcessItem[];
}

export type DisplayProcessEntry = DisplayProcessItem | DisplayProcessToolFragment;

export interface SubagentInfo {
  toolCallID: string;
  description: string;
  active: boolean;
}

export interface SubagentGroup {
  parentToolCallID: string;
  description: string;
  items: ExtendedProcessItem[];
  anchor: number;
  active: boolean;
}

export interface TextProcessSegment {
  text: string;
  processItems: ExtendedProcessItem[];
  subagentGroups: SubagentGroup[];
}

function isSubagentToolName(toolName?: string): boolean {
  return (
    toolName === "Agent" ||
    toolName === "Task" ||
    toolName === "subagent" ||
    toolName === "invoke_subagent"
  );
}

function collectSubagentSignals(process: ExtendedProcessItem[]) {
  const startedIDs = new Set<string>();
  const finishedIDs = new Set<string>();
  const resolvedIDs = new Set<string>();
  for (const item of process) {
    if (!item.toolCallId) continue;
    if (item.type === "subagent_started") startedIDs.add(item.toolCallId);
    if (item.type === "subagent_completed" || item.type === "subagent_failed") {
      finishedIDs.add(item.toolCallId);
    }
    if (item.type === "tool_result") resolvedIDs.add(item.toolCallId);
  }
  return { startedIDs, finishedIDs, resolvedIDs };
}

function subagentIsActive(
  toolCallID: string,
  startedIDs: Set<string>,
  finishedIDs: Set<string>,
  resolvedIDs: Set<string>,
): boolean {
  if (startedIDs.has(toolCallID) || finishedIDs.has(toolCallID)) {
    return !finishedIDs.has(toolCallID);
  }
  return !resolvedIDs.has(toolCallID);
}

export function getSubagentSummary(process: ExtendedProcessItem[]): SubagentInfo[] {
  const { startedIDs, finishedIDs, resolvedIDs } = collectSubagentSignals(process);
  const subagents: SubagentInfo[] = [];
  for (const item of process) {
    if (item.type === "tool_call" && isSubagentToolName(item.toolName) && item.toolCallId) {
      subagents.push({
        toolCallID: item.toolCallId,
        description: subagentDescription(item),
        active: subagentIsActive(item.toolCallId, startedIDs, finishedIDs, resolvedIDs),
      });
    }
  }
  return subagents;
}

export function partitionSubagentItems(items: ExtendedProcessItem[]): {
  mainItems: ExtendedProcessItem[];
  subagentGroups: SubagentGroup[];
  mainCounts: number[];
} {
  const mainItems: ExtendedProcessItem[] = [];
  const mainCounts: number[] = [0];
  const grouped = new Map<string, { items: ExtendedProcessItem[]; anchor: number }>();

  for (const item of items) {
    const parent = item.parentToolCallId;
    if (item.type === "subagent_started" || item.type === "subagent_completed") {
      // Pure lifecycle signals consumed for active status
    } else if (!parent) {
      mainItems.push(item);
    } else {
      const existing = grouped.get(parent);
      if (existing) {
        existing.items.push(item);
      } else {
        grouped.set(parent, { items: [item], anchor: mainItems.length });
      }
    }
    mainCounts.push(mainItems.length);
  }

  const { startedIDs, finishedIDs, resolvedIDs } = collectSubagentSignals(items);
  const spawningCalls = new Map<string, { description: string; anchor: number }>();
  mainItems.forEach((item, index) => {
    if (item.type === "tool_call" && item.toolCallId && !spawningCalls.has(item.toolCallId)) {
      spawningCalls.set(item.toolCallId, {
        description: subagentDescription(item),
        anchor: index,
      });
    }
  });

  const subagentGroups: SubagentGroup[] = [];
  for (const [parentToolCallID, group] of grouped) {
    const spawn = spawningCalls.get(parentToolCallID);
    subagentGroups.push({
      parentToolCallID,
      description: spawn?.description ?? "Subagent",
      items: group.items,
      anchor: spawn?.anchor ?? group.anchor,
      active: subagentIsActive(parentToolCallID, startedIDs, finishedIDs, resolvedIDs),
    });
  }
  return { mainItems, subagentGroups, mainCounts };
}

function subagentDescription(item: ExtendedProcessItem): string {
  const input =
    item.input && typeof item.input === "object" && !Array.isArray(item.input)
      ? (item.input as Record<string, unknown>)
      : null;
  const raw =
    (typeof input?.description === "string" ? input.description : null) ??
    (typeof input?.subagent_type === "string" ? input.subagent_type : null) ??
    (typeof input?.Role === "string"
      ? typeof input?.TypeName === "string"
        ? `${input.Role} (${input.TypeName})`
        : input.Role
      : null) ??
    (typeof input?.TypeName === "string" ? input.TypeName : null) ??
    (typeof input?.prompt === "string" ? input.prompt : null) ??
    (typeof input?.Prompt === "string" ? input.Prompt : null) ??
    (typeof input?.task === "string"
      ? typeof input?.agent === "string"
        ? `${input.agent}: ${input.task}`
        : input.task
      : null) ??
    (typeof input?.agent === "string" ? input.agent : null) ??
    "Subagent";
  return raw.length <= 60 ? raw : `${raw.slice(0, 59)}…`;
}

export function mergeToolProcessItems(items: ExtendedProcessItem[]): DisplayProcessItem[] {
  const merged: DisplayProcessItem[] = [];
  const toolCallIndexByID = new Map<string, number>();

  for (const item of items) {
    if (item.type === "tool_call") {
      merged.push({ ...item });
      if (item.toolCallId) {
        toolCallIndexByID.set(item.toolCallId, merged.length - 1);
      }
      continue;
    }

    if (item.type === "tool_result") {
      const matchingIndex = item.toolCallId
        ? toolCallIndexByID.get(item.toolCallId)
        : findPreviousOpenToolCallIndex(merged, item);

      if (matchingIndex !== undefined) {
        const existing = merged[matchingIndex];
        if (existing) {
          merged[matchingIndex] = mergeToolProcessPair(existing, item);
          continue;
        }
      }
    }

    merged.push({ ...item });
  }

  return merged;
}

function findPreviousOpenToolCallIndex(
  items: DisplayProcessItem[],
  result: ExtendedProcessItem,
): number | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index];
    if (candidate?.type !== "tool_call" || candidate.result) continue;
    if (candidate.toolName && result.toolName && candidate.toolName !== result.toolName) {
      continue;
    }
    return index;
  }
  return undefined;
}

export function mergeToolProcessPair(
  call: DisplayProcessItem,
  result: ExtendedProcessItem,
): DisplayProcessItem {
  return {
    ...call,
    toolName: call.toolName ?? result.toolName,
    toolCallId: call.toolCallId ?? result.toolCallId,
    status: result.status ?? call.status,
    input: call.input ?? result.input,
    output: result.output ?? result.text ?? call.output,
    result,
  };
}

export function groupProcessFragments(items: DisplayProcessItem[]): DisplayProcessEntry[] {
  const grouped: DisplayProcessEntry[] = [];
  let tools: DisplayProcessItem[] = [];

  const flushTools = () => {
    if (tools.length === 0) return;
    grouped.push({ type: "tool_fragment", items: tools });
    tools = [];
  };

  for (const item of items) {
    if (item.type === "thinking") {
      flushTools();
      grouped.push(item);
      continue;
    }
    tools.push(item);
  }

  flushTools();
  return grouped;
}

export function skillInvocation(
  item: ExtendedProcessItem,
): { name: string; args?: string } | undefined {
  if (item.toolName !== "Skill") return undefined;
  const inp =
    item.input && typeof item.input === "object" && !Array.isArray(item.input)
      ? (item.input as Record<string, unknown>)
      : null;
  const rawInp =
    item.raw && typeof item.raw === "object" && !Array.isArray(item.raw)
      ? ((item.raw as Record<string, unknown>).input as Record<string, unknown> | undefined)
      : undefined;
  const name =
    (typeof inp?.skill === "string" ? inp.skill : undefined) ??
    (typeof rawInp?.skill === "string" ? rawInp.skill : undefined);
  if (!name) return undefined;
  const args =
    (typeof inp?.args === "string" ? inp.args : undefined) ??
    (typeof rawInp?.args === "string" ? rawInp.args : undefined);
  return { name, args: args?.trim() || undefined };
}

const PROCESS_BREAK_RE = /<!-- process-break:(\d+) -->/g;

/** Only public progress belongs on the clipboard. Preserve indentation in Markdown. */
export function replyPlainText(text: string, items: ExtendedProcessItem[]): string {
  const paragraphs: string[] = [];
  for (const item of items) {
    if (item.type === "commentary" && !item.parentToolCallId && item.text?.trim()) {
      paragraphs.push(item.text);
    }
  }
  const body = text.replace(/\n*<!-- process-break:\d+ -->\n*/g, "\n\n").replace(/^\n+|\n+$/g, "");
  if (body) paragraphs.push(body);
  return paragraphs.join("\n\n");
}

export function splitByProcessBreaks(
  text: string,
  mainItems: ExtendedProcessItem[],
  mainCounts: number[],
  subagentGroups: SubagentGroup[],
): TextProcessSegment[] | null {
  const safeText = text ?? "";
  const matches = [...safeText.matchAll(PROCESS_BREAK_RE)];
  if (matches.length === 0) {
    // ACP and Pi keep the final answer separate from public progress. A
    // commentary item occupies its original position in the raw process list.
    const segments: TextProcessSegment[] = [];
    let start = 0;
    let heading = "";
    function append(end: number) {
      segments.push({
        text: heading,
        processItems: mainItems.slice(start, end),
        subagentGroups: subagentGroups.filter(
          (group) => group.anchor >= start && group.anchor < end,
        ),
      });
    }
    for (const [index, item] of mainItems.entries()) {
      if (item.type !== "commentary" || !item.text?.trim()) continue;
      append(index);
      heading = item.text;
      start = index + 1;
    }
    if (!segments.length) return null;
    append(Number.POSITIVE_INFINITY);
    segments.push({ text: safeText, processItems: [], subagentGroups: [] });
    return segments;
  }

  const toMainCount = (n: number): number =>
    mainCounts[Math.max(0, Math.min(n, mainCounts.length - 1))] ?? 0;

  const segments: TextProcessSegment[] = [];
  let lastTextEnd = 0;
  let lastProcessEnd = 0;

  for (const match of matches) {
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + match[0].length;
    const processCount = toMainCount(Number.parseInt(match[1] ?? "0", 10));

    const rawText = safeText.slice(lastTextEnd, matchStart);
    const trimmed = rawText.replace(/^\n+|\n+$/g, "");
    segments.push({
      text: trimmed,
      processItems: mainItems.slice(lastProcessEnd, processCount),
      subagentGroups: subagentGroups.filter(
        (group) => group.anchor >= lastProcessEnd && group.anchor < processCount,
      ),
    });

    lastTextEnd = matchEnd;
    lastProcessEnd = processCount;
  }

  const trailing = safeText.slice(lastTextEnd).replace(/^\n+|\n+$/g, "");
  segments.push({
    text: trailing,
    processItems: mainItems.slice(lastProcessEnd),
    subagentGroups: subagentGroups.filter((group) => group.anchor >= lastProcessEnd),
  });

  return segments;
}

export function processFromMetadata(
  metadata: Record<string, unknown> | undefined,
): ExtendedProcessItem[] {
  if (metadata?.process && Array.isArray(metadata.process) && metadata.process.length > 0) {
    return metadata.process as ExtendedProcessItem[];
  }
  if (typeof metadata?.thinking === "string" && metadata.thinking.trim() !== "") {
    return [{ type: "thinking", text: metadata.thinking }];
  }
  return [];
}

export function processFromStreaming(item: {
  process?: ExtendedProcessItem[];
  thinking?: string;
}): ExtendedProcessItem[] {
  if (item.process && item.process.length > 0) return item.process;
  if (item.thinking && item.thinking.trim() !== "") {
    return [{ type: "thinking", text: item.thinking }];
  }
  return [];
}
