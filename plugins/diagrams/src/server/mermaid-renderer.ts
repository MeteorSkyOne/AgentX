import { parseFlowchart } from "./mermaid-flowchart.ts";
import {
  type GraphDirection,
  type GraphEdge,
  type GraphNode,
  type PieSlice,
  renderGraphSvg,
  renderPieSvg,
  renderSequenceSvg,
  type SequenceItem,
  type SequenceParticipant,
} from "./mermaid-layout.ts";
import { DiagramRenderError } from "./svg-sanitizer.ts";

const MAX_LINES = 2_000;
const MAX_NODES = 500;
const MAX_EDGES = 2_000;
const MAX_SEQUENCE_ITEMS = 500;
const MAX_PIE_SLICES = 100;

function parseSequenceDiagram(lines: Array<{ text: string; lineNo: number }>): string {
  const participants = new Map<string, SequenceParticipant>();
  const items: SequenceItem[] = [];
  let blockDepth = 0;

  const ensureParticipant = (id: string, label?: string, isActor = false) => {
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
    if (/^(?:loop|alt|opt|par|critical|break|rect)\b/i.test(text)) {
      blockDepth += 1;
      continue;
    }
    if (/^(?:else|and|option)\b/i.test(text)) continue;
    if (/^end$/i.test(text)) {
      if (blockDepth === 0) {
        throw new DiagramRenderError(
          400,
          "mermaid_syntax_error",
          `Line ${lineNo}: unexpected "end" in sequenceDiagram`,
        );
      }
      blockDepth -= 1;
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

    const msgMatch =
      /^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*([+-])?\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(
        text,
      );
    if (msgMatch?.[1] && msgMatch[2] && msgMatch[4]) {
      ensureParticipant(msgMatch[1]);
      ensureParticipant(msgMatch[4]);
      if (items.length >= MAX_SEQUENCE_ITEMS) {
        throw new DiagramRenderError(400, "diagram_complexity_limit", "Too many sequence messages");
      }
      items.push({
        kind: "message",
        from: msgMatch[1],
        to: msgMatch[4],
        label: msgMatch[5]?.trim() ?? "",
        dashed: msgMatch[2].startsWith("--"),
      });
      continue;
    }

    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      `Line ${lineNo}: invalid sequenceDiagram statement "${text.slice(0, 48)}"`,
    );
  }

  if (blockDepth !== 0) {
    throw new DiagramRenderError(400, "mermaid_syntax_error", "Unclosed block in sequenceDiagram");
  }
  if (participants.size === 0) {
    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      "sequenceDiagram contains no participants or messages",
    );
  }

  return renderSequenceSvg(Array.from(participants.values()), items);
}

function parseStateDiagram(lines: Array<{ text: string; lineNo: number }>): string {
  const nodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];

  const ensureState = (rawId: string, label?: string) => {
    const isTerminal = rawId === "[*]";
    const id = isTerminal ? "__start_end__" : rawId;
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
      label: label ?? (isTerminal ? "*" : rawId),
      shape: isTerminal ? "circle" : "round",
    });
    return id;
  };

  for (const { text, lineNo } of lines) {
    if (/^(?:direction|note\b)/i.test(text)) continue;

    const aliasMatch = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(text);
    if (aliasMatch?.[1] && aliasMatch[2]) {
      ensureState(aliasMatch[2], aliasMatch[1]);
      continue;
    }

    const transMatch =
      /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/.exec(text);
    if (transMatch?.[1] && transMatch[2]) {
      const from = ensureState(transMatch[1]);
      const to = ensureState(transMatch[2]);
      if (edges.length >= MAX_EDGES) {
        throw new DiagramRenderError(400, "diagram_complexity_limit", "Too many state transitions");
      }
      edges.push({ from, to, label: transMatch[3]?.trim() ?? "", style: "solid" });
      continue;
    }

    const descMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(text);
    if (descMatch?.[1] && descMatch[2]) {
      ensureState(descMatch[1], `${descMatch[1]}: ${descMatch[2].trim()}`);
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
    const commentIdx = trimmed.indexOf("%%");
    const cleaned = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
    if (cleaned) {
      contentLines.push({ text: cleaned, lineNo: i + 1 });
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
