import { readFileSync } from "node:fs";
import type { Agent, ConversationSkill } from "@agentx/protocol";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { OrchestratorActionError } from "./orchestrator-actions.ts";

export interface ParsedSlashCommand {
  name: string;
  args: string;
  targets: string[];
}

export type SkillWithDetails = ConversationSkill & {
  displayName?: string;
  prompt?: string;
  filePath?: string;
  conflictsWithBuiltin?: boolean;
};

export const BUILTIN_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "new",
  "clear",
  "skills",
  "compact",
  "plan",
  "init",
  "model",
  "effort",
  "commit",
  "push",
  "review",
  "stop",
  "cancel",
  "discuss",
  "goal",
  "status",
]);

const TARGET_HANDLE_RE = /^[a-zA-Z0-9_-]+$/;
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

export function canonicalSkillName(name: string): string {
  return name.trim().toLowerCase().replaceAll("_", "-");
}

export function isBuiltinSlashCommand(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return BUILTIN_SLASH_COMMANDS.has(lower) || BUILTIN_SLASH_COMMANDS.has(canonicalSkillName(lower));
}

export function isClaudeAgentKind(kind: string): boolean {
  return kind === "claude" || kind === "claude_persistent";
}

export function supportsCompactCommand(kind: string): boolean {
  return isClaudeAgentKind(kind) || kind === "pi" || kind === "agy";
}

function parseSlashTargetToken(field: string): string | null {
  if (!field.startsWith("@") || field.length <= 1) return null;
  const handle = field.slice(1);
  if (!TARGET_HANDLE_RE.test(handle)) return null;
  return handle.toLowerCase();
}

export function parseSlashCommand(body: string): ParsedSlashCommand | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith("/")) return null;
  const fields = trimmed.split(/\s+/);
  const rawName = fields[0]?.slice(1).toLowerCase() ?? "";
  if (!rawName) {
    throw new OrchestratorActionError(400, "unknown command");
  }
  const targets: string[] = [];
  const argParts: string[] = [];
  for (const field of fields.slice(1)) {
    const target = parseSlashTargetToken(field);
    if (target !== null) {
      targets.push(target);
    } else {
      argParts.push(field);
    }
  }
  return { name: rawName, args: argParts.join(" "), targets };
}

function dedupeHandles(handles: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of handles) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  return unique;
}

export function resolveSingleCommandTarget(
  members: readonly ResolvedConversationMember[],
  handles: readonly string[],
): ResolvedConversationMember {
  const unique = dedupeHandles(handles);
  if (unique.length === 0) {
    if (members.length === 0) {
      throw new OrchestratorActionError(400, "no agents are available in this conversation");
    }
    if (members.length === 1 && members[0]) {
      return members[0];
    }
    throw new OrchestratorActionError(
      400,
      "command requires an @agent target when multiple agents are in this conversation",
    );
  }
  if (unique.length > 1) {
    throw new OrchestratorActionError(400, "command supports exactly one @agent target");
  }
  const wanted = unique[0] ?? "";
  const match = members.find((m) => m.agent.handle.toLowerCase() === wanted);
  if (!match) {
    throw new OrchestratorActionError(400, `unknown agent @${wanted}`);
  }
  return match;
}

export function resolveMultiCommandTargets(
  members: readonly ResolvedConversationMember[],
  handles: readonly string[],
): ResolvedConversationMember[] {
  if (members.length === 0) {
    throw new OrchestratorActionError(400, "no agents are available in this conversation");
  }
  const unique = dedupeHandles(handles);
  if (unique.length === 0) {
    return [...members];
  }
  const targets: ResolvedConversationMember[] = [];
  for (const handle of unique) {
    const match = members.find((m) => m.agent.handle.toLowerCase() === handle);
    if (!match) {
      throw new OrchestratorActionError(400, `unknown agent @${handle}`);
    }
    targets.push(match);
  }
  return targets;
}

export function buildCommandRunPrompt(
  commandName: string,
  rawArgs: string,
  agent: Agent,
): { prompt: string; permissionMode?: string } {
  const args = rawArgs.trim();
  switch (commandName) {
    case "plan": {
      if (!args) {
        throw new OrchestratorActionError(400, "/plan requires a task");
      }
      return {
        prompt:
          "Create a concrete implementation plan for the following task. Do not modify files. Do not run destructive commands. Return only the plan, risks, and any blocking questions.\n\nTask:\n" +
          args,
        permissionMode: "plan",
      };
    }
    case "init": {
      if (isClaudeAgentKind(agent.kind)) {
        return { prompt: "/init" };
      }
      return {
        prompt:
          "Initialize this workspace for an AI coding agent by creating or updating AGENTS.md with concise repository instructions, commands, architecture notes, and coding conventions. Preserve existing useful guidance.",
      };
    }
    case "commit": {
      let prompt =
        "Inspect the current git status and diff in this workspace, run relevant tests when needed, then create a git commit. Do not push. Use a concise commit message that reflects the change.";
      if (args) prompt += `\n\nAdditional instructions:\n${args}`;
      return { prompt };
    }
    case "push": {
      let prompt =
        "Push the current branch. If no upstream is configured, set the upstream only when an origin remote exists; otherwise report the failure clearly. Do not force push unless the user explicitly asked for it.";
      if (args) prompt += `\n\nAdditional instructions:\n${args}`;
      return { prompt };
    }
    case "review": {
      let prompt =
        "Review the current workspace changes. Prioritize bugs, behavioral regressions, missing tests, and concrete risks. Start with findings ordered by severity and include file and line references when possible.";
      if (args) prompt += `\n\nAdditional instructions:\n${args}`;
      return { prompt };
    }
    default:
      throw new OrchestratorActionError(400, "unknown command");
  }
}

function loadSkillPromptBody(skill: SkillWithDetails): string {
  if (typeof skill.prompt === "string" && skill.prompt.trim().length > 0) {
    return skill.prompt.trim();
  }
  if (typeof skill.filePath === "string" && skill.filePath.trim().length > 0) {
    try {
      const raw = readFileSync(skill.filePath, "utf8");
      const stripped = raw.replace(FRONTMATTER_RE, "").trim();
      if (stripped) return stripped;
    } catch {
      // Fall through to description fallback if file cannot be read.
    }
  }
  return skill.description.trim() || skill.name;
}

export function buildSkillPrompt(skill: SkillWithDetails, rawArgs: string): string {
  const args = rawArgs.trim();
  const title = skill.displayName?.trim() || skill.name;
  const description = skill.description.trim();
  const instructions = loadSkillPromptBody(skill);
  const lines = [
    "Use the following skill instructions to handle the user's request.",
    "",
    `Skill: ${title}`,
  ];
  if (description) {
    lines.push(`Description: ${description}`);
  }
  lines.push(
    "",
    "Skill instructions:",
    instructions,
    "",
    "User request:",
    args || "No additional request was provided. Follow the skill instructions.",
  );
  return lines.join("\n");
}

function prefixHandles(handles: readonly string[]): string[] {
  return handles.map((h) => `@${h}`);
}

function targetedCommandSuffix(handles: readonly string[], allAgents: boolean): string {
  if (allAgents) return "";
  if (handles.length === 1 && handles[0]) return ` for @${handles[0]}`;
  return " for selected agents";
}

export function formatNewContextBody(handles: readonly string[], allAgents: boolean): string {
  if (allAgents) return "New context for all agents";
  if (handles.length === 1 && handles[0]) return `New context for @${handles[0]}`;
  return `New context for ${prefixHandles(handles).join(", ")}`;
}

export function formatStopCommandBody(
  handles: readonly string[],
  stoppedHandles: readonly string[],
  stopped: number,
  allAgents: boolean,
): string {
  if (stopped === 0) {
    if (allAgents) return "No active agent runs to stop";
    if (handles.length === 1 && handles[0]) return `No active run for @${handles[0]}`;
    return "No active runs for selected agents";
  }
  if (allAgents) {
    return stopped === 1 ? "Stopped 1 active agent run" : `Stopped ${stopped} active agent runs`;
  }
  const mentions = prefixHandles(stoppedHandles);
  if (stopped === 1 && mentions.length === 1 && mentions[0]) {
    return `Stopped active run for ${mentions[0]}`;
  }
  return `Stopped ${stopped} active agent runs for ${mentions.join(", ")}`;
}

export function formatCancelCommandBody(params: {
  handles: readonly string[];
  canceledHandles: readonly string[];
  unsupportedHandles: readonly string[];
  requested: number;
  unsupported: number;
  allAgents: boolean;
}): string {
  const { handles, canceledHandles, unsupportedHandles, requested, unsupported, allAgents } =
    params;
  if (requested === 0) {
    const suffix = targetedCommandSuffix(handles, allAgents);
    if (unsupported > 0) {
      return `No cancellable active agent runs${suffix} (/cancel is only supported by runtimes with soft interrupt)`;
    }
    return `No active agent runs to cancel${suffix}`;
  }
  let body = `Cancel requested for ${requested} active agent run${requested === 1 ? "" : "s"}`;
  if (canceledHandles.length > 0 && !allAgents) {
    body += ` for ${prefixHandles(canceledHandles).join(", ")}`;
  }
  if (unsupported > 0) {
    body += `; ${unsupported} active run${unsupported === 1 ? "" : "s"} do not support /cancel`;
    if (unsupportedHandles.length > 0 && !allAgents) {
      body += ` for ${prefixHandles(unsupportedHandles).join(", ")}`;
    }
  }
  return body;
}

export function formatSkillsListBody(
  agentHandle: string,
  skills: ReadonlyArray<SkillWithDetails & { conflictsWithBuiltin: boolean }>,
): string {
  if (skills.length === 0) {
    return `No skills found for @${agentHandle}.`;
  }
  const lines = [`Skills for @${agentHandle}:`];
  for (const skill of skills) {
    let line = `- /${skill.name}`;
    if (skill.description.trim()) {
      line += ` - ${skill.description.trim()}`;
    }
    if (skill.conflictsWithBuiltin) {
      line += " (built-in command takes precedence)";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
