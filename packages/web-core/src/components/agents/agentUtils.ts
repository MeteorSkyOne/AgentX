import type { SystemPromptMode, Workspace } from "@agentx/protocol";

export const AGENT_RUNTIME_OPTIONS = [
  { value: "claude", label: "Claude" },
  { value: "codex", label: "Codex" },
  { value: "pi", label: "Pi" },
  { value: "agy", label: "Antigravity" },
  { value: "fake", label: "Fake" },
] as const;

export const SYSTEM_PROMPT_MODE_OPTIONS: ReadonlyArray<{
  value: SystemPromptMode;
  label: string;
}> = [
  { value: "append", label: "Append" },
  { value: "replace", label: "Replace" },
];

export function agentProviderFromKind(kind: string): string {
  if (kind.startsWith("claude")) return "claude";
  if (kind.startsWith("codex")) return "codex";
  return kind;
}

export function agentPersistentFromKind(kind: string): boolean {
  return kind.endsWith("-persistent");
}

export function agentProviderHasPersistentToggle(provider: string): boolean {
  return provider === "claude" || provider === "codex";
}

export function agentKindFromProviderPersistent(provider: string, persistent: boolean): string {
  if (persistent && agentProviderHasPersistentToggle(provider)) {
    return `${provider}-persistent`;
  }
  return provider;
}

export function agentKindLabel(kind: string): string {
  switch (kind) {
    case "claude":
      return "Claude";
    case "claude-persistent":
      return "Claude (Persistent)";
    case "codex":
      return "Codex";
    case "codex-persistent":
      return "Codex (Persistent)";
    case "pi":
      return "Pi";
    case "agy":
      return "Antigravity";
    case "fake":
      return "Fake";
    default:
      return kind;
  }
}

export function agentKindBadgeTone(kind: string): string {
  const provider = agentProviderFromKind(kind);
  switch (provider) {
    case "claude":
      return "border-[oklch(0.65_0.15_50/0.45)] bg-[oklch(0.65_0.15_50/0.12)] text-[oklch(0.65_0.15_50)]";
    case "codex":
      return "border-[oklch(0.6_0.2_145/0.45)] bg-[oklch(0.6_0.2_145/0.12)] text-[oklch(0.6_0.2_145)]";
    case "pi":
      return "border-[oklch(0.6_0.16_290/0.45)] bg-[oklch(0.6_0.16_290/0.12)] text-[oklch(0.6_0.16_290)]";
    case "agy":
      return "border-[oklch(0.58_0.18_245/0.45)] bg-[oklch(0.58_0.18_245/0.12)] text-[oklch(0.58_0.18_245)]";
    default:
      return "border-border bg-secondary/40 text-muted-foreground";
  }
}

export function agentEffortOptions(kind: string): readonly string[] {
  const provider = agentProviderFromKind(kind);
  if (provider === "codex") return ["minimal", "low", "medium", "high", "xhigh"];
  if (provider === "claude") return ["low", "medium", "high", "max"];
  return ["low", "medium", "high"];
}

export function agentKindSupportsFastMode(kind: string): boolean {
  const provider = agentProviderFromKind(kind);
  return provider === "codex" || provider === "claude";
}

export function isProviderLimitAgent(kind?: string): boolean {
  if (!kind) return false;
  const provider = agentProviderFromKind(kind);
  return provider === "claude" || provider === "codex";
}

export function systemPromptPlaceholder(mode: SystemPromptMode): string {
  return mode === "replace"
    ? "Replaces the provider default system prompt..."
    : "Appended to the provider default system prompt...";
}

export function formatWorkspaceLabel(ws: Workspace): string {
  return `${ws.name} (${ws.path})`;
}

export function defaultAgentInstructionPath(kind?: string): string {
  const provider = kind ? agentProviderFromKind(kind) : "";
  if (provider === "claude") return "CLAUDE.md";
  if (provider === "codex" || provider === "pi" || provider === "agy") return "AGENTS.md";
  return "README.md";
}
