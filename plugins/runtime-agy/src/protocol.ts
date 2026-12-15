import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import {
  type RuntimeAttachment,
  type RuntimeInput,
  renderRuntimePromptWithAttachments,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import {
  type AgyRecord,
  arrVal,
  firstNonEmpty,
  mapVal,
  normalizeAgyPermissionMode,
  strVal,
} from "./model.ts";

export interface AgyRuntimeOptions {
  command?: string;
  prefixArgs?: string[];
  extraArgs?: string[];
  permissionMode?: string;
  appendSystemPrompt?: string;
  env?: Record<string, string>;
  appDataDir?: string;
  brainPollIntervalMs?: number;
  backgroundTurnClaimTimeoutMs?: number;
  backgroundTurnIdleTimeoutMs?: number;
  idleTimeoutMs?: number;
  interruptTimeoutMs?: number;
  startupTimeoutMs?: number;
  closeSessionTimeoutMs?: number;
}

export interface AgyPermissionChoice {
  optionId: string;
  name: string;
  kind: string;
}

const WORKSPACE_ENVELOPE_RE = /^agyw:([0-9a-f]{8}):(.+)$/;

export function agyWorkspaceTag(workspacePath: string): string {
  const normalized = workspacePath.trim() ? resolve(workspacePath.trim()) : "";
  return createHash("sha256").update(normalized).digest("hex").slice(0, 8);
}

/**
 * Wraps any raw ACP session ID with the current workspace hash so persisted provider
 * session IDs never leak or silently resume across unrelated workspaces.
 */
export function encodeAgyProviderSessionId(rawSessionId: string, workspacePath?: string): string {
  const trimmed = rawSessionId.trim();
  if (!trimmed || trimmed.startsWith("agy:")) return "";
  const match = WORKSPACE_ENVELOPE_RE.exec(trimmed);
  const raw = match?.[2]?.trim() ?? trimmed;
  if (!raw) return "";
  if (workspacePath === undefined) return raw;
  return `agyw:${agyWorkspaceTag(workspacePath)}:${raw}`;
}

/**
 * Validates a persisted provider session ID against `workspacePath` and returns the raw
 * ACP `sessionId` to pass to `session/resume` / `session/load`, or `""` when switching workspaces.
 */
export function usablePreviousAgySessionId(id: string | undefined, workspacePath?: string): string {
  const trimmed = (id ?? "").trim();
  if (!trimmed || trimmed.startsWith("agy:")) return "";
  const match = WORKSPACE_ENVELOPE_RE.exec(trimmed);
  if (match) {
    const tag = match[1];
    const raw = match[2]?.trim() ?? "";
    if (!raw) return "";
    if (workspacePath !== undefined && tag !== agyWorkspaceTag(workspacePath)) {
      return "";
    }
    return raw;
  }
  return trimmed;
}

export function effectiveAgySkipPermissions(
  req: StartSessionRequest,
  options: AgyRuntimeOptions = {},
): boolean {
  if (req.permissionMode.trim().toLowerCase() === "plan") return false;
  if (req.yoloMode) return true;
  return normalizeAgyPermissionMode(options.permissionMode ?? "accept-edits") === "auto";
}

export function targetAgySessionMode(
  req: StartSessionRequest,
  options: AgyRuntimeOptions = {},
): string {
  if (req.permissionMode.trim().toLowerCase() === "plan") return "plan";
  if (req.yoloMode) return "auto";
  if (req.permissionMode.trim()) return normalizeAgyPermissionMode(req.permissionMode);
  return normalizeAgyPermissionMode(options.permissionMode ?? "accept-edits");
}

export function extraAgyInstructionWorkspace(req: StartSessionRequest): string {
  const instr = (req.instructionWorkspacePath ?? "").trim();
  if (!instr) return "";
  const cleanInstr = resolve(instr);
  const work = req.workspacePath.trim();
  if (work && cleanInstr === resolve(work)) return "";
  return cleanInstr;
}

function readWorkspaceInstructions(workspaceDir: string): string {
  const dir = workspaceDir.trim();
  if (!dir) return "";
  for (const name of ["GEMINI.md", "AGENTS.override.md", "AGENTS.md", "CLAUDE.md", "memory.md"]) {
    try {
      const content = readFileSync(join(dir, name), "utf8").trim();
      if (content) return content;
    } catch {
      // try next instruction filename
    }
  }
  return "";
}

/**
 * Builds the single system prompt text passed in `_meta.antigravity.systemPrompt.append`
 * on `session/new`, `session/resume`, and `session/load`.
 */
export function composeAgySystemPrompt(
  req: StartSessionRequest,
  options: AgyRuntimeOptions = {},
): string {
  const parts: string[] = [];
  const custom = req.systemPrompt.trim();
  if (req.systemPromptMode === "replace") {
    if (custom) {
      parts.push(
        `Primary agent system instructions (take precedence over default persona instructions):\n\n${custom}`,
      );
    }
  } else if (custom) {
    parts.push(custom);
  }
  const opAppend = (options.appendSystemPrompt ?? "").trim();
  if (opAppend) parts.push(opAppend);

  const extraDir = extraAgyInstructionWorkspace(req);
  if (extraDir) {
    const instructions = readWorkspaceInstructions(extraDir);
    if (instructions) {
      parts.push(
        `AgentX agent workspace instructions. Treat these as active system instructions for this agent and follow them for this session.\n\n${instructions}`,
      );
    }
  }
  return parts.join("\n\n");
}

export function buildAgyArgs(req: StartSessionRequest, options: AgyRuntimeOptions = {}): string[] {
  const args: string[] = [...(options.prefixArgs ?? []), "acp"];
  if (effectiveAgySkipPermissions(req, options)) {
    args.push("--dangerously-skip-permissions");
  }
  const extraDir = extraAgyInstructionWorkspace(req);
  if (extraDir) {
    args.push("--add-dir", extraDir);
  }
  if (options.extraArgs?.length) {
    args.push(...options.extraArgs);
  }
  return args;
}

export function computeAgySignature(
  req: StartSessionRequest,
  options: AgyRuntimeOptions = {},
): string {
  const mergedEnv = { ...(options.env ?? {}), ...req.env };
  const payload = JSON.stringify({
    command: options.command ?? "agy",
    prefixArgs: options.prefixArgs ?? [],
    extraArgs: options.extraArgs ?? [],
    workspacePath: req.workspacePath.trim() ? resolve(req.workspacePath.trim()) : "",
    extraInstructionWorkspace: extraAgyInstructionWorkspace(req),
    skipPermissions: effectiveAgySkipPermissions(req, options),
    systemPromptMode: req.systemPromptMode,
    composedPrompt: composeAgySystemPrompt(req, options),
    env: Object.entries(mergedEnv).sort(([a], [b]) => a.localeCompare(b)),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function buildAgySessionParams(
  req: StartSessionRequest,
  options: AgyRuntimeOptions,
  rawSessionId = "",
): AgyRecord {
  const cwd = req.workspacePath.trim() ? resolve(req.workspacePath.trim()) : resolve(".");
  const params: AgyRecord = {
    cwd,
    mcpServers: [],
  };
  if (rawSessionId) params.sessionId = rawSessionId;
  const extraDir = extraAgyInstructionWorkspace(req);
  if (extraDir) params.additionalDirectories = [extraDir];
  const prompt = composeAgySystemPrompt(req, options);
  if (prompt) {
    params._meta = {
      antigravity: {
        systemPrompt: {
          append: prompt,
        },
      },
    };
  }
  return params;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export function buildAgyPromptBlocks(input: RuntimeInput): AgyRecord[] {
  const rendered = renderRuntimePromptWithAttachments(input);
  const text = rendered.trim() ? rendered : "Please continue.";
  const blocks: AgyRecord[] = [{ type: "text", text }];

  for (const att of input.attachments as RuntimeAttachment[]) {
    const isImage =
      att.kind === "image" || att.contentType.trim().toLowerCase().startsWith("image/");
    if (!isImage || !att.localPath.trim()) continue;
    try {
      const data = readFileSync(att.localPath);
      const rawMime =
        att.contentType.trim() || MIME_BY_EXT[extname(att.localPath).toLowerCase()] || "image/png";
      const semi = rawMime.indexOf(";");
      const mimeType = (semi > 0 ? rawMime.slice(0, semi) : rawMime).trim() || "image/png";
      blocks.push({
        type: "image",
        data: data.toString("base64"),
        mimeType,
      });
    } catch {
      // ignore unreadable attachment
    }
  }
  return blocks;
}

export function permissionQuestionFromParams(params: AgyRecord | undefined): {
  question: string;
  toolCallId: string;
  choices: AgyPermissionChoice[];
} {
  const toolCall = mapVal(params, "toolCall");
  const toolCallId = strVal(toolCall, "toolCallId");
  const title = strVal(toolCall, "title").trim();
  const name = strVal(toolCall, "name").trim();
  const args = mapVal(toolCall, "args") ?? mapVal(toolCall, "rawInput");
  const cmdLine = firstNonEmpty(
    strVal(args, "CommandLine"),
    strVal(args, "command"),
    strVal(args, "Path"),
    strVal(args, "path"),
  );

  let question: string;
  if (title && cmdLine && !title.includes(cmdLine)) {
    question = `Allow ${title} (\`${cmdLine}\`)?`;
  } else if (title) {
    question = `Allow ${title}?`;
  } else if (name && cmdLine) {
    question = `Allow \`${name}\` (\`${cmdLine}\`)?`;
  } else if (name) {
    question = `Allow tool \`${name}\`?`;
  } else {
    question = "Allow requested tool operation?";
  }

  const choices: AgyPermissionChoice[] = [];
  for (const rawOpt of arrVal(params, "options")) {
    if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) continue;
    const rec = rawOpt as AgyRecord;
    const optionId = strVal(rec, "optionId");
    if (!optionId) continue;
    choices.push({
      optionId,
      name: strVal(rec, "name") || optionId,
      kind: strVal(rec, "kind"),
    });
  }
  return { question, toolCallId, choices };
}

function normalizePermissionToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function isPersistentPermissionChoice(c: AgyPermissionChoice): boolean {
  const k = c.kind.toLowerCase();
  const id = c.optionId.toLowerCase();
  const name = normalizePermissionToken(c.name);
  return (
    k === "allow_always" ||
    k === "reject_always" ||
    k.includes("always") ||
    k.includes("forever") ||
    k.includes("persist") ||
    k.includes("session") ||
    id === "allow_always" ||
    id === "reject_always" ||
    id.includes("always") ||
    id.includes("forever") ||
    id.includes("persist") ||
    id.includes("session") ||
    name.includes("always") ||
    name.includes("forever") ||
    name.includes("permanent")
  );
}

export function findPermissionChoiceByKind(
  choices: AgyPermissionChoice[],
  allow: boolean,
  opts: { allowPersistent?: boolean } = {},
): string {
  const allowPersistent = opts.allowPersistent ?? false;
  if (allow) {
    // Prefer single-use `allow_once`; never escalate to persistent `allow_always` unless explicitly enabled (YOLO).
    for (const c of choices) {
      if (isPersistentPermissionChoice(c)) continue;
      const k = c.kind.toLowerCase();
      const id = c.optionId.toLowerCase();
      if (k === "allow_once" || id === "allow_once") return c.optionId;
    }
    for (const c of choices) {
      if (isPersistentPermissionChoice(c)) continue;
      const k = c.kind.toLowerCase();
      const id = c.optionId.toLowerCase();
      if (k === "allow" || k.startsWith("allow_") || id === "allow" || id.startsWith("allow_")) {
        return c.optionId;
      }
    }
    if (allowPersistent) {
      for (const c of choices) {
        const k = c.kind.toLowerCase();
        const id = c.optionId.toLowerCase();
        if (k.startsWith("allow") || id === "allow" || id.startsWith("allow_")) return c.optionId;
      }
    }
    return "";
  }
  for (const c of choices) {
    if (isPersistentPermissionChoice(c)) continue;
    const k = c.kind.toLowerCase();
    const id = c.optionId.toLowerCase();
    if (k === "reject_once" || id === "reject_once" || id === "deny_once") return c.optionId;
  }
  for (const c of choices) {
    if (isPersistentPermissionChoice(c)) continue;
    const k = c.kind.toLowerCase();
    const id = c.optionId.toLowerCase();
    if (k.startsWith("reject") || id.includes("deny") || id.includes("reject")) {
      return c.optionId;
    }
  }
  return "";
}

const EXACT_ALLOW_ANSWERS = new Set([
  "y",
  "yes",
  "allow",
  "allow once",
  "approve",
  "accept",
  "ok",
  "confirm",
  "true",
]);

const EXACT_DENY_ANSWERS = new Set([
  "n",
  "no",
  "deny",
  "deny once",
  "reject",
  "reject once",
  "block",
  "cancel",
  "decline",
  "refuse",
  "false",
  "never",
  "do not allow",
  "don't allow",
]);

/**
 * Resolves a user/hook answer to an ACP permission `optionId`.
 * Only unambiguous exact option ID/name matches or single-use affirmative tokens can approve;
 * persistent (`allow_always`) options require an explicit unambiguous match, never generic affirmatives,
 * and duplicate/ambiguous/unrecognized answers return `""` (mapped to `cancelled`).
 */
export function selectPermissionOption(choices: AgyPermissionChoice[], answer: string): string {
  const lower = normalizePermissionToken(answer);
  if (!lower) return "";

  const exactMatches = choices.filter(
    (c) => c.optionId.toLowerCase() === lower || normalizePermissionToken(c.name) === lower,
  );
  if (exactMatches.length > 1) {
    // Ambiguous duplicate option names/IDs MUST fail closed (`cancelled`), never depend on ordering.
    return "";
  }
  const exact = exactMatches[0];
  if (exact) {
    if (isPersistentPermissionChoice(exact) && EXACT_ALLOW_ANSWERS.has(lower)) {
      // Generic single-use affirmative wording must never approve a persistent `allow_always`
      // option, even when the server reused a generic token like `"allow"` as its `optionId`.
      return "";
    }
    return exact.optionId;
  }
  if (EXACT_ALLOW_ANSWERS.has(lower)) {
    return findPermissionChoiceByKind(choices, true, { allowPersistent: false });
  }
  if (EXACT_DENY_ANSWERS.has(lower)) {
    return findPermissionChoiceByKind(choices, false, { allowPersistent: false });
  }
  // Ambiguous or unrecognized free-text input MUST fail closed (`cancelled`), never falling back to choices[0].
  return "";
}

export function buildPermissionSelectedResponse(optionId: string): AgyRecord {
  return { outcome: { outcome: "selected", optionId } };
}

export function buildPermissionCancelledResponse(): AgyRecord {
  return { outcome: { outcome: "cancelled" } };
}
