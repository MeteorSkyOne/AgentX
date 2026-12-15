import type {
  DisplayProcessEntry,
  DisplayProcessItem,
  ExtendedProcessItem,
} from "./subagentGrouping.ts";
import { skillInvocation } from "./subagentGrouping.ts";

export function processItemKey(item: DisplayProcessItem, index: number): string {
  if (item.toolCallId) return `tool-${item.toolCallId}`;
  if (item.result?.toolCallId) return `tool-${item.result.toolCallId}`;
  if (typeof item.processIndex === "number") return `${item.type}-${item.processIndex}`;
  return `${item.type}-${index}`;
}

export function processEntryKey(item: DisplayProcessEntry, index: number): string {
  if ("items" in item && item.type === "tool_fragment") {
    const first = item.items[0];
    return `tool-fragment-${first ? processItemKey(first, index) : index}`;
  }
  return processItemKey(item, index);
}

export function toolFragmentNames(items: DisplayProcessItem[]): string {
  const names = Array.from(
    new Set(
      items
        .map((item) => {
          const skill = skillInvocation(item);
          return skill ? `/${skill.name}` : item.toolName;
        })
        .filter((name): name is string => Boolean(name)),
    ),
  );
  if (names.length === 0) return "";
  if (names.length <= 3) return names.join(", ");
  return `${names.slice(0, 3).join(", ")} +${names.length - 3}`;
}

export interface ToolPreview {
  title?: string;
  command?: string;
  body?: string;
  params: Array<[string, string]>;
}

export function toolPreview(item: DisplayProcessItem): ToolPreview {
  const resultItem = item.result ?? (item.type === "tool_result" ? item : undefined);
  const inputValue =
    item.type === "tool_result" && !item.result ? item.input : (item.input ?? resultItem?.input);
  const outputValue = resultItem?.output ?? resultItem?.text ?? resultItem?.raw;
  const command =
    extractCommand(inputValue) ?? extractCommand(item.raw) ?? extractCommand(resultItem?.raw);
  const cwd =
    extractString(inputValue, "cwd", "workdir", "working_directory") ??
    extractString(item.raw, "cwd", "workdir", "working_directory");
  const description =
    extractString(inputValue, "description", "reason", "toolSummary") ??
    extractString(item.raw, "description", "reason", "toolSummary");
  const body = resultItem ? toolOutputText(outputValue) : undefined;
  const params = previewParams(
    inputValue,
    new Set([
      "command",
      "cmd",
      "CommandLine",
      "cwd",
      "workdir",
      "working_directory",
      "description",
      "reason",
      "toolSummary",
    ]),
  );
  const skill = skillInvocation(item);

  return {
    title: skill
      ? skill.args
        ? `/${skill.name} ${skill.args}`
        : `/${skill.name}`
      : (description ?? (cwd ? `cwd: ${cwd}` : undefined)),
    command,
    body: body && body !== command ? clampText(body, 4000) : undefined,
    params,
  };
}

function extractCommand(value: unknown): string | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const command = record.command ?? record.cmd ?? record.CommandLine;
  if (Array.isArray(command)) {
    return command
      .map((part) =>
        /^[A-Za-z0-9_/:=.,@%+-]+$/.test(String(part)) ? String(part) : JSON.stringify(String(part)),
      )
      .join(" ");
  }
  if (typeof command === "string" && command.trim() !== "") return command;
  const nested = asRecord(record.input) ?? asRecord(record.arguments);
  return nested ? extractCommand(nested) : undefined;
}

function extractString(value: unknown, ...keys: string[]): string | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  for (const key of keys) {
    const item = record[key];
    if (typeof item === "string" && item.trim() !== "") return item;
  }
  return undefined;
}

function previewParams(value: unknown, excluded: Set<string>): Array<[string, string]> {
  const record = asRecord(value);
  if (!record) return [];
  return Object.entries(record)
    .filter(([key]) => !excluded.has(key))
    .slice(0, 6)
    .map(([key, v]) => [key, compactValue(v)]);
}

function toolOutputText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (!record) return value === undefined || value === null ? undefined : compactValue(value);
  for (const key of [
    "output",
    "aggregated_output",
    "content",
    "result",
    "stdout",
    "stderr",
    "formatted_output",
  ]) {
    const item = record[key];
    if (typeof item === "string" && item !== "") return item;
  }
  return formatJSON(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function compactValue(value: unknown): string {
  if (typeof value === "string") return clampText(value, 240).replace(/\s+/g, " ");
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value == null) return "";
  return clampText(formatJSON(value), 240).replace(/\s+/g, " ");
}

function clampText(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit).trimEnd()}\n...`;
}

export function shortID(value: string): string {
  return value.length > 18 ? `${value.slice(0, 10)}...${value.slice(-4)}` : value;
}

export function formatJSON(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

export function rawProcessValue(item: DisplayProcessItem): unknown {
  if (item.result) {
    return {
      call: rawSingleProcessValue(item),
      result: rawSingleProcessValue(item.result),
    };
  }
  return rawSingleProcessValue(item);
}

function rawSingleProcessValue(item: ExtendedProcessItem): unknown {
  if (item.raw !== undefined) return item.raw;
  if (item.input !== undefined || item.output !== undefined) {
    return {
      ...(item.input !== undefined ? { input: item.input } : {}),
      ...(item.output !== undefined ? { output: item.output } : {}),
    };
  }
  return undefined;
}
