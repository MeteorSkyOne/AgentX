import type { ConversationType, Message, TeamMetadata } from "@agentx/protocol";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { OrchestratorActionError } from "./orchestrator-actions.ts";

export const DEFAULT_TEAM_MAX_BATCHES = 3;
export const DEFAULT_TEAM_MAX_RUNS = 8;
export const MIN_TEAM_MAX_BATCHES = 1;
export const MAX_TEAM_MAX_BATCHES = 20;
export const MIN_TEAM_MAX_RUNS = 1;
export const MAX_TEAM_MAX_RUNS = 50;

export interface TeamBudget {
  maxBatches: number;
  maxRuns: number;
}

export interface TeamTranscriptEntry {
  handle: string;
  name: string;
  body: string;
}

export interface TeamHandoff {
  target: ResolvedConversationMember;
  prompt: string;
  sourceMessageId: string;
}

export interface ParsedDiscussCommand {
  isDiscuss: boolean;
  targetHandles: string[];
  prompt: string;
  startsOnNewLine?: boolean;
}

export interface TeamBeforeHandoffPayload {
  orgId: string;
  conversationType: ConversationType;
  conversationId: string;
  teamSessionId: string;
  rootMessageId: string;
  leaderAgentId: string;
  fromAgentId: string;
  toAgentId: string;
  toHandle: string;
  prompt: string;
  turn: number;
  batchesUsed: number;
  runsUsed: number;
  maxBatches: number;
  maxRuns: number;
}

export function validateTeamBudget(maxBatches: number, maxRuns: number): void {
  if (
    !Number.isInteger(maxBatches) ||
    maxBatches < MIN_TEAM_MAX_BATCHES ||
    maxBatches > MAX_TEAM_MAX_BATCHES
  ) {
    throw new Error(
      `Invalid teamMaxBatches: must be between ${MIN_TEAM_MAX_BATCHES} and ${MAX_TEAM_MAX_BATCHES}`,
    );
  }
  if (!Number.isInteger(maxRuns) || maxRuns < MIN_TEAM_MAX_RUNS || maxRuns > MAX_TEAM_MAX_RUNS) {
    throw new Error(
      `Invalid teamMaxRuns: must be between ${MIN_TEAM_MAX_RUNS} and ${MAX_TEAM_MAX_RUNS}`,
    );
  }
  if (maxRuns < maxBatches) {
    throw new Error(
      "Invalid team budget: teamMaxRuns must be greater than or equal to teamMaxBatches",
    );
  }
}

export function normalizeTeamBudget(
  settings?: { teamMaxBatches?: number; teamMaxRuns?: number } | null,
): TeamBudget {
  const maxBatches =
    settings?.teamMaxBatches && settings.teamMaxBatches > 0
      ? Math.min(MAX_TEAM_MAX_BATCHES, Math.max(MIN_TEAM_MAX_BATCHES, settings.teamMaxBatches))
      : DEFAULT_TEAM_MAX_BATCHES;
  const rawMaxRuns =
    settings?.teamMaxRuns && settings.teamMaxRuns > 0
      ? Math.min(MAX_TEAM_MAX_RUNS, Math.max(MIN_TEAM_MAX_RUNS, settings.teamMaxRuns))
      : DEFAULT_TEAM_MAX_RUNS;
  return { maxBatches, maxRuns: Math.max(maxBatches, rawMaxRuns) };
}

const DISCUSS_CMD_RE = /^[ \t\r\n]*\/discuss(?=$|[ \t\r\n])/i;
const SAME_LINE_HANDLE_RE = /^[ \t]+@([a-zA-Z0-9][a-zA-Z0-9_-]*)(?=$|[ \t\r\n])/;

export function parseDiscussCommand(body: string): ParsedDiscussCommand {
  const cmdMatch = DISCUSS_CMD_RE.exec(body);
  if (!cmdMatch) {
    return { isDiscuss: false, targetHandles: [], prompt: "" };
  }

  let cursor = cmdMatch[0].length;
  const targetHandles: string[] = [];
  while (cursor < body.length) {
    const m = SAME_LINE_HANDLE_RE.exec(body.slice(cursor));
    if (!m?.[1]) break;
    targetHandles.push(m[1].toLowerCase());
    cursor += m[0].length;
  }

  let rest = body.slice(cursor).trimEnd();
  let startsOnNewLine = false;
  if (/^[ \t]*\r?\n/.test(rest)) {
    startsOnNewLine = true;
    rest = rest.replace(/^[ \t]*\r?\n/, "");
  } else {
    rest = rest.replace(/^[ \t]+/, "");
  }
  return startsOnNewLine
    ? { isDiscuss: true, targetHandles, prompt: rest, startsOnNewLine: true }
    : { isDiscuss: true, targetHandles, prompt: rest };
}

export function resolveDiscussTargets(
  members: ResolvedConversationMember[],
  targetHandles: string[],
  prompt: string,
): ResolvedConversationMember[] {
  if (!prompt.trim()) {
    throw new OrchestratorActionError(400, "Invalid /discuss command: requires a prompt");
  }
  if (members.length === 0) {
    throw new OrchestratorActionError(
      400,
      "Invalid /discuss command: no enabled agents in this conversation",
    );
  }
  if (targetHandles.length === 0) {
    throw new OrchestratorActionError(
      400,
      "Invalid /discuss command: requires at least two @agent targets",
    );
  }
  const byHandle = new Map<string, ResolvedConversationMember>();
  for (const member of members) {
    if (member.agent.handle) {
      byHandle.set(member.agent.handle.toLowerCase(), member);
    }
  }
  const targets: ResolvedConversationMember[] = [];
  const seen = new Set<string>();
  for (const raw of targetHandles) {
    const handle = raw.toLowerCase();
    const member = byHandle.get(handle);
    if (!member) {
      throw new OrchestratorActionError(
        400,
        `Invalid /discuss target: agent "@${handle}" is not in this conversation`,
      );
    }
    if (seen.has(member.agent.id)) continue;
    seen.add(member.agent.id);
    targets.push(member);
  }
  if (targets.length < 2) {
    throw new OrchestratorActionError(
      400,
      "Invalid /discuss command: requires at least two unique @agent targets",
    );
  }
  return targets;
}

const NEWLINE_BODY_START_RE = /^[ \t]|^(?:`{3,}|~{3,})|^@/;

export function formatDiscussMessageBody(
  targets: ResolvedConversationMember[],
  prompt: string,
  startsOnNewLine = false,
): string {
  const handles = targets.map((t) => `@${t.agent.handle}`);
  const trimmedEnd = prompt.trimEnd();
  const sep = startsOnNewLine || NEWLINE_BODY_START_RE.test(trimmedEnd) ? "\n" : " ";
  return `${handles.join(" ")}${sep}${trimmedEnd}`;
}

export function makeTeamMetadata(params: {
  sessionId: string;
  rootMessageId: string;
  leaderAgentId: string;
  phase: "leader" | "discussion" | "summary";
  turn: number;
  sourceMessageId?: string;
}): TeamMetadata {
  const meta: TeamMetadata = {
    sessionId: params.sessionId,
    rootMessageId: params.rootMessageId,
    leaderAgentId: params.leaderAgentId,
    phase: params.phase,
    turn: params.turn,
  };
  if (params.sourceMessageId) {
    meta.sourceMessageId = params.sourceMessageId;
  }
  return meta;
}

function parseHandoffLine(line: string): { handle: string; task: string } | null {
  if (!line.startsWith("@")) return null;
  let end = 1;
  while (end < line.length) {
    const ch = line.charCodeAt(end);
    const isAlnum =
      (ch >= 97 && ch <= 122) ||
      (ch >= 65 && ch <= 90) ||
      (ch >= 48 && ch <= 57) ||
      ch === 95 ||
      ch === 45;
    if (isAlnum) {
      end += 1;
      continue;
    }
    break;
  }
  if (end === 1) return null;
  if (end < line.length) {
    const sep = line[end];
    if (sep !== " " && sep !== "\t" && sep !== ":" && sep !== "-") {
      return null;
    }
  }
  const handle = line.slice(1, end);
  const task = line
    .slice(end)
    .replace(/^[\s:-]+/, "")
    .trim();
  return { handle, task };
}

const CANDIDATE_HANDOFF_LINE_RE = /^( {0,3})(@.*)$/;

/**
 * Identifies raw source lines that start with a valid top-level `@` handoff candidate
 * (0-3 leading spaces) and survive CommonMark block & inline code/quote/HTML filtering.
 * Returning the original raw lines guarantees that Markdown decoding (escaped `\@`,
 * HTML entities like `&#64;`) never synthesizes handoffs and real task text is never altered.
 */
function extractSurvivingHandoffLines(body: string): string[] {
  const lines = body.split(/\r?\n/);
  let token = `AXHANDOFF${crypto.randomUUID().replaceAll("-", "")}`;
  while (body.includes(token)) {
    token = `AXHANDOFF${crypto.randomUUID().replaceAll("-", "")}`;
  }

  let candidateCount = 0;
  const annotated = lines.map((line, idx) => {
    const match = CANDIDATE_HANDOFF_LINE_RE.exec(line);
    if (!match?.[2]) return line;
    candidateCount += 1;
    return `${match[1] ?? ""}${token}L${idx}E ${match[2]}`;
  });
  if (candidateCount === 0) return [];

  const filtered = Bun.markdown.render(annotated.join("\n"), {
    code: () => "\n",
    codespan: () => "",
    blockquote: () => "\n",
    heading: () => "\n",
    html: () => "",
    hr: () => "\n",
    table: () => "\n",
    link: () => "",
    image: () => "",
    strong: () => "",
    emphasis: () => "",
    strikethrough: () => "",
    list: (children) => `${children}\n`,
    listItem: (children) => `${children}\n`,
    paragraph: (children) => `${children}\n`,
    text: (children) => children,
  });

  const survivingIndices = new Set<number>();
  const markerRe = new RegExp(`\\b${token}L(\\d+)E\\b`, "g");
  for (const match of filtered.matchAll(markerRe)) {
    if (match[1]) {
      survivingIndices.add(Number(match[1]));
    }
  }

  const result: string[] = [];
  for (const idx of Array.from(survivingIndices).sort((a, b) => a - b)) {
    const rawLine = lines[idx];
    if (rawLine !== undefined) result.push(rawLine);
  }
  return result;
}

export function parseTeamHandoffs(
  roster: ResolvedConversationMember[],
  speakerAgentId: string,
  sourceMessageId: string,
  body: string,
): TeamHandoff[] {
  const known = new Map<string, ResolvedConversationMember>();
  for (const member of roster) {
    if (member.agent.handle) {
      known.set(member.agent.handle.toLowerCase(), member);
    }
  }

  const raw: TeamHandoff[] = [];
  for (const originalLine of extractSurvivingHandoffLines(body)) {
    const leftTrimmed = originalLine.replace(/^[ \t]+/, "");
    if (!leftTrimmed.startsWith("@")) continue;

    const parsed = parseHandoffLine(leftTrimmed);
    if (!parsed) continue;
    const target = known.get(parsed.handle.toLowerCase());
    if (!target || target.agent.id === speakerAgentId) continue;

    raw.push({
      target,
      prompt: parsed.task || "Please respond to the previous team handoff.",
      sourceMessageId,
    });
  }

  // Deduplicate handoffs targeting the same agent in a batch by concatenating tasks.
  const deduped: TeamHandoff[] = [];
  const indexByAgent = new Map<string, number>();
  for (const handoff of raw) {
    const existingIdx = indexByAgent.get(handoff.target.agent.id);
    if (existingIdx !== undefined) {
      const existing = deduped[existingIdx];
      if (existing && handoff.prompt.trim()) {
        existing.prompt = `${existing.prompt}\n${handoff.prompt.trim()}`.trim();
      }
      continue;
    }
    indexByAgent.set(handoff.target.agent.id, deduped.length);
    deduped.push(handoff);
  }
  return deduped;
}

export function formatTeamTranscript(transcript: TeamTranscriptEntry[]): string {
  if (transcript.length === 0) return "(no completed team messages)";
  return transcript
    .map((entry) => `@${entry.handle} (${entry.name}):\n${entry.body.trim()}`)
    .join("\n\n")
    .trim();
}

export function buildTeamProtocolContext(input: {
  rootMessage: Message;
  roster: ResolvedConversationMember[];
  leader: ResolvedConversationMember;
  speaker: ResolvedConversationMember;
  budget: TeamBudget;
  runsUsed: number;
  batchesUsed: number;
  summaryMode?: boolean;
  discussionDigest?: string;
}): string {
  const lines: string[] = [
    "AgentX team collaboration protocol for this turn.",
    `Team leader: @${input.leader.agent.handle} (${input.leader.agent.name})`,
    `You are: @${input.speaker.agent.handle} (${input.speaker.agent.name})`,
    `Budget: ${input.batchesUsed}/${input.budget.maxBatches} batches used, ${input.runsUsed}/${input.budget.maxRuns} agent runs used.`,
    "",
    "Team roster:",
  ];
  for (const member of input.roster) {
    const desc = member.agent.description.trim() || "No description configured.";
    lines.push(`- @${member.agent.handle} (${member.agent.name}): ${desc}`);
  }
  lines.push("", "Original user request:", input.rootMessage.body.trim(), "", "Rules:");
  if (input.summaryMode) {
    lines.push(
      "- Produce the final answer for the user now.",
      "- Do not hand off to another agent and do not write @handle delegation lines.",
      "- Synthesize the team discussion, call out important disagreement, and give a concrete recommendation.",
    );
    const digest = input.discussionDigest?.trim();
    if (digest) {
      lines.push("", "Team discussion digest:", digest);
    }
    return lines.join("\n").trim();
  }
  if (input.speaker.agent.id !== input.leader.agent.id) {
    lines.push(
      "- Answer the leader's current handoff directly.",
      "- Do not hand off to another agent and do not write @handle delegation lines.",
      "- The leader will decide whether the discussion should continue after your reply.",
    );
    return lines.join("\n").trim();
  }
  lines.push(
    "- Answer the current task directly when you can.",
    "- You control whether team discussion continues after each round.",
    "- Only involve another member when their configured responsibility is needed.",
    "- To involve a member, put each handoff on its own line starting with @handle followed by a concrete task.",
    "- Do not use @handle for casual mentions, acknowledgements, or final answers.",
    "- Do not hand off to yourself. Do not repeat the same request to a member who already answered it; use a new concrete follow-up when another turn is needed.",
    "- If budget is nearly exhausted, prefer a concise answer over another handoff.",
  );
  return lines.join("\n").trim();
}

export function buildTeamLeaderDecisionPrompt(
  rootMessage: Message,
  transcript: TeamTranscriptEntry[],
): string {
  return [
    "Review the team discussion so far and decide the next step.",
    "",
    "Original user request:",
    rootMessage.body.trim(),
    "",
    "Team discussion so far:",
    formatTeamTranscript(transcript),
    "",
    "If another team member needs to respond, write one or more @handle handoff lines with concrete follow-up tasks.",
    "If the discussion is sufficient, write the final answer for the user and do not include @handle handoff lines.",
  ].join("\n");
}

export function buildTeamSummaryPrompt(
  rootMessage: Message,
  transcript: TeamTranscriptEntry[],
  stopReason: string,
): string {
  return [
    "The team discussion is complete. Provide the final answer to the user.",
    `Stop reason: ${stopReason}`,
    "",
    "Original user request:",
    rootMessage.body.trim(),
    "",
    "Team discussion:",
    formatTeamTranscript(transcript),
    "",
    "Return a concise final answer. Do not write any @handle handoff lines.",
  ].join("\n");
}
