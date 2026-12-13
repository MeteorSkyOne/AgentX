import { parseFlowchart } from "./mermaid-flowchart.ts";
import {
  type GraphDirection,
  type GraphEdge,
  type GraphNode,
  type PieSlice,
  renderGraphSvg,
  type SequenceFrame,
  type SequenceItem,
  type SequenceParticipant,
} from "./mermaid-layout.ts";
import { renderPieSvg, renderSequenceSvg } from "./mermaid-layout-extra.ts";
import { DiagramRenderError } from "./svg-sanitizer.ts";

const MAX_LINES = 2_000;
const MAX_NODES = 500;
const MAX_EDGES = 2_000;
const MAX_SEQUENCE_ITEMS = 500;
const MAX_PIE_SLICES = 100;
const MAX_ID_LEN = 128;

// Ordered longest-first so `-->>` / `-->` are ALWAYS matched before `->>` / `->`
// even when participant IDs contain hyphens (e.g. `web-client-->>api-server`).
const SEQUENCE_ARROWS = ["-->>", "--x", "--)", "-->", "->>", "-x", "-)", "->"] as const;
const VALID_PARTICIPANT_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

function parseSequenceMessageLine(
  text: string,
): { from: string; to: string; dashed: boolean; label: string } | null {
  const colonIdx = text.indexOf(":");
  if (colonIdx <= 0) return null;
  const lhs = text.slice(0, colonIdx);
  const label = text.slice(colonIdx + 1).trim();

  for (let i = 0; i < lhs.length; i++) {
    if (lhs[i] !== "-") continue;
    for (const op of SEQUENCE_ARROWS) {
      if (!lhs.startsWith(op, i)) continue;
      const from = lhs.slice(0, i).trim();
      let to = lhs.slice(i + op.length).trim();
      if (to.startsWith("+") || to.startsWith("-")) {
        to = to.slice(1).trim();
      }
      if (
        from.length > 0 &&
        from.length <= MAX_ID_LEN &&
        to.length > 0 &&
        to.length <= MAX_ID_LEN &&
        VALID_PARTICIPANT_ID_RE.test(from) &&
        VALID_PARTICIPANT_ID_RE.test(to)
      ) {
        return { from, to, dashed: op.startsWith("--"), label };
      }
    }
  }
  return null;
}

function parseSequenceDiagram(lines: Array<{ text: string; lineNo: number }>): string {
  const participants = new Map<string, SequenceParticipant>();
  const items: SequenceItem[] = [];
  const frames: SequenceFrame[] = [];
  const frameStack: SequenceFrame[] = [];

  const ensureParticipant = (id: string, label?: string, isActor = false) => {
    if (id.length > MAX_ID_LEN) {
      throw new DiagramRenderError(400, "mermaid_syntax_error", "Participant identifier too long");
    }
    const existing = participants.get(id);
    if (existing) {
      if (label) existing.label = label;
      if (isActor) existing.isActor = true;
      return;
    }
    if (participants.size >= MAX_NODES) {
      throw new DiagramRenderError(
        400,
        "diagram_complexity_limit",
        "Too many sequence participants",
      );
    }
    participants.set(id, { id, label: label ?? id, isActor });
  };

  for (const { text, lineNo } of lines) {
    if (/^(?:autonumber|activate|deactivate|title\b)/i.test(text)) continue;

    const frameStart = /^(loop|alt|opt|par|critical|break|rect)(?:\s+(.*))?$/i.exec(text);
    if (frameStart?.[1]) {
      const frame: SequenceFrame = {
        kind: frameStart[1].toLowerCase(),
        label: frameStart[2]?.trim() ?? "",
        startRow: items.length,
        endRow: items.length,
        depth: frameStack.length,
        dividers: [],
      };
      frames.push(frame);
      frameStack.push(frame);
      continue;
    }

    const branchMatch = /^(else|and|option)(?:\s+(.*))?$/i.exec(text);
    if (branchMatch?.[1]) {
      const kw = branchMatch[1].toLowerCase();
      const top = frameStack[frameStack.length - 1];
      const allowed =
        (kw === "else" && top?.kind === "alt") ||
        (kw === "and" && top?.kind === "par") ||
        (kw === "option" && top?.kind === "critical");
      if (!top || !allowed) {
        throw new DiagramRenderError(
          400,
          "mermaid_syntax_error",
          `Line ${lineNo}: unexpected "${kw}" outside matching sequence block`,
        );
      }
      top.dividers.push({ kind: kw, label: branchMatch[2]?.trim() ?? "", row: items.length });
      continue;
    }

    if (/^end$/i.test(text)) {
      const top = frameStack.pop();
      if (!top) {
        throw new DiagramRenderError(
          400,
          "mermaid_syntax_error",
          `Line ${lineNo}: unexpected "end" in sequenceDiagram`,
        );
      }
      top.endRow = Math.max(top.startRow + 1, items.length);
      continue;
    }

    const partMatch = /^(participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(text);
    if (partMatch?.[1] && partMatch[2]) {
      ensureParticipant(partMatch[2], partMatch[3]?.trim(), partMatch[1].toLowerCase() === "actor");
      continue;
    }

    const noteMatch =
      /^Note\s+(left of|right of|over)\s+([A-Za-z0-9_.-]+)(?:\s*,\s*([A-Za-z0-9_.-]+))?\s*:\s*(.*)$/i.exec(
        text,
      );
    if (noteMatch?.[1] && noteMatch[2]) {
      const posWord = noteMatch[1].toLowerCase();
      const from = noteMatch[2];
      const to = noteMatch[3] ?? from;
      ensureParticipant(from);
      ensureParticipant(to);
      if (items.length >= MAX_SEQUENCE_ITEMS) {
        throw new DiagramRenderError(400, "diagram_complexity_limit", "Too many sequence items");
      }
      items.push({
        kind: "note",
        from,
        to,
        label: noteMatch[4]?.trim() ?? "",
        dashed: false,
        position: posWord.startsWith("left")
          ? "left"
          : posWord.startsWith("right")
            ? "right"
            : "over",
      });
      continue;
    }

    const parsedMsg = parseSequenceMessageLine(text);
    if (parsedMsg) {
      ensureParticipant(parsedMsg.from);
      ensureParticipant(parsedMsg.to);
      if (items.length >= MAX_SEQUENCE_ITEMS) {
        throw new DiagramRenderError(400, "diagram_complexity_limit", "Too many sequence messages");
      }
      items.push({
        kind: "message",
        from: parsedMsg.from,
        to: parsedMsg.to,
        label: parsedMsg.label,
        dashed: parsedMsg.dashed,
      });
      continue;
    }

    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      `Line ${lineNo}: invalid sequenceDiagram statement "${text.slice(0, 48)}"`,
    );
  }

  if (frameStack.length !== 0) {
    throw new DiagramRenderError(400, "mermaid_syntax_error", "Unclosed block in sequenceDiagram");
  }
  if (participants.size === 0) {
    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      "sequenceDiagram contains no participants or messages",
    );
  }

  return renderSequenceSvg(Array.from(participants.values()), items, frames);
}

function parseStateDiagram(lines: Array<{ text: string; lineNo: number }>): string {
  const nodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];

  const ensureState = (rawId: string, role: "source" | "target" | "named", label?: string) => {
    const isTerminal = rawId === "[*]";
    const id = isTerminal ? (role === "source" ? "__start__" : "__end__") : rawId;
    if (id.length > MAX_ID_LEN) {
      throw new DiagramRenderError(400, "mermaid_syntax_error", "State identifier too long");
    }
    const existing = nodesMap.get(id);
    if (existing) {
      if (label) existing.label = label;
      return id;
    }
    if (nodesMap.size >= MAX_NODES) {
      throw new DiagramRenderError(400, "diagram_complexity_limit", "Too many states");
    }
    nodesMap.set(id, {
      id,
      label: label ?? (isTerminal ? "" : rawId),
      shape: isTerminal ? (role === "source" ? "start" : "end") : "round",
    });
    return id;
  };

  for (const { text, lineNo } of lines) {
    if (/^(?:direction|note\b)/i.test(text)) continue;

    const aliasMatch = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(text);
    if (aliasMatch?.[1] && aliasMatch[2]) {
      ensureState(aliasMatch[2], "named", aliasMatch[1]);
      continue;
    }

    const transMatch =
      /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/.exec(text);
    if (transMatch?.[1] && transMatch[2]) {
      const from = ensureState(transMatch[1], "source");
      const to = ensureState(transMatch[2], "target");
      if (edges.length >= MAX_EDGES) {
        throw new DiagramRenderError(400, "diagram_complexity_limit", "Too many state transitions");
      }
      edges.push({ from, to, label: transMatch[3]?.trim() ?? "", style: "solid" });
      continue;
    }

    const descMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(text);
    if (descMatch?.[1] && descMatch[2]) {
      ensureState(descMatch[1], "named", `${descMatch[1]}: ${descMatch[2].trim()}`);
      continue;
    }

    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      `Line ${lineNo}: invalid stateDiagram statement "${text.slice(0, 48)}"`,
    );
  }

  if (nodesMap.size === 0) {
    throw new DiagramRenderError(400, "mermaid_syntax_error", "stateDiagram contains no states");
  }
  return renderGraphSvg("TD", Array.from(nodesMap.values()), edges);
}

function parsePieDiagram(
  headerRest: string,
  lines: Array<{ text: string; lineNo: number }>,
): string {
  let title = headerRest
    .replace(/^showData\s*/i, "")
    .replace(/^title\s+/i, "")
    .trim();
  const slices: PieSlice[] = [];

  for (const { text, lineNo } of lines) {
    if (/^title\s+/i.test(text)) {
      title = text.replace(/^title\s+/i, "").trim();
      continue;
    }
    const sliceMatch = /^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/.exec(text);
    if (!sliceMatch?.[1] || !sliceMatch[2]) {
      throw new DiagramRenderError(
        400,
        "mermaid_syntax_error",
        `Line ${lineNo}: invalid pie slice syntax "${text.slice(0, 48)}"`,
      );
    }
    const value = Number(sliceMatch[2]);
    if (!Number.isFinite(value) || value < 0) {
      throw new DiagramRenderError(
        400,
        "mermaid_syntax_error",
        `Line ${lineNo}: invalid pie value`,
      );
    }
    if (slices.length >= MAX_PIE_SLICES) {
      throw new DiagramRenderError(400, "diagram_complexity_limit", "Too many pie slices");
    }
    slices.push({ label: sliceMatch[1], value });
  }

  if (slices.length === 0) {
    throw new DiagramRenderError(400, "mermaid_syntax_error", "pie diagram contains no slices");
  }
  return renderPieSvg(title, slices);
}

function stripInlineCommentAndSplitStatements(rawLine: string): string[] {
  let inQuote: '"' | "'" | null = null;
  let bracketDepth = 0;
  let end = rawLine.length;

  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "%" && rawLine[i + 1] === "%") {
      end = i;
      break;
    }
  }

  const withoutComment = rawLine.slice(0, end).trim();
  if (!withoutComment) return [];

  const parts: string[] = [];
  let start = 0;
  inQuote = null;
  bracketDepth = 0;
  for (let i = 0; i < withoutComment.length; i++) {
    const ch = withoutComment[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]" || ch === ")" || ch === "}") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (ch === ";" && bracketDepth === 0) {
      const seg = withoutComment.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = withoutComment.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

export function renderMermaidSvg(source: string): string {
  const rawLines = source.replace(/\r\n?/g, "\n").split("\n");
  if (rawLines.length > MAX_LINES) {
    throw new DiagramRenderError(
      400,
      "diagram_complexity_limit",
      `Mermaid source exceeds maximum of ${MAX_LINES} lines`,
    );
  }

  const contentLines: Array<{ text: string; lineNo: number }> = [];
  let inFrontmatter = false;
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = (rawLines[i] ?? "").trim();
    if (i === 0 && trimmed === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") inFrontmatter = false;
      continue;
    }
    if (!trimmed || trimmed.startsWith("%%")) continue;
    for (const stmt of stripInlineCommentAndSplitStatements(trimmed)) {
      contentLines.push({ text: stmt, lineNo: i + 1 });
    }
  }

  if (inFrontmatter) {
    throw new DiagramRenderError(400, "mermaid_syntax_error", "Unclosed Mermaid frontmatter block");
  }

  const header = contentLines[0];
  if (!header) {
    throw new DiagramRenderError(400, "mermaid_syntax_error", "Mermaid diagram source is empty");
  }
  const rest = contentLines.slice(1);

  const flowMatch = /^(?:flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?$/i.exec(header.text);
  if (flowMatch) {
    const dir = (flowMatch[1]?.toUpperCase() ?? "TD") as GraphDirection;
    return parseFlowchart(dir, rest);
  }

  if (/^sequenceDiagram$/i.test(header.text)) {
    return parseSequenceDiagram(rest);
  }

  if (/^stateDiagram(?:-v2)?$/i.test(header.text)) {
    return parseStateDiagram(rest);
  }

  const pieMatch = /^pie(?:\s+(.*))?$/i.exec(header.text);
  if (pieMatch) {
    return parsePieDiagram(pieMatch[1] ?? "", rest);
  }

  throw new DiagramRenderError(
    400,
    "mermaid_syntax_error",
    `Unsupported or invalid Mermaid diagram header "${header.text.slice(0, 48)}"`,
  );
}
