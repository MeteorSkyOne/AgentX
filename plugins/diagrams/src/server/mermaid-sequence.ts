import type {
  SequenceArrowHead,
  SequenceFrame,
  SequenceItem,
  SequenceParticipant,
} from "./mermaid-layout.ts";
import { renderSequenceSvg } from "./mermaid-layout-extra.ts";
import { DiagramRenderError } from "./svg-sanitizer.ts";

const MAX_NODES = 500;
const MAX_SEQUENCE_ITEMS = 500;
const MAX_ID_LEN = 128;

// Ordered longest-first so `-->>` / `-->` are ALWAYS matched before `->>` / `->`
// even when participant IDs contain hyphens (e.g. `web-client-->>api-server`).
const SEQUENCE_ARROWS: ReadonlyArray<{
  op: string;
  dashed: boolean;
  head: SequenceArrowHead;
}> = [
  { op: "-->>", dashed: true, head: "arrow" },
  { op: "--x", dashed: true, head: "cross" },
  { op: "--)", dashed: true, head: "async" },
  { op: "-->", dashed: true, head: "open" },
  { op: "->>", dashed: false, head: "arrow" },
  { op: "-x", dashed: false, head: "cross" },
  { op: "-)", dashed: false, head: "async" },
  { op: "->", dashed: false, head: "open" },
];

const VALID_PARTICIPANT_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const SEQUENCE_DIRECTIVE_RE =
  /^(?:autonumber|(?:activate|deactivate)\s+[A-Za-z0-9_.-]+|title(?:\s*:.*|\s+.*))$/i;
const SEQ_FRAME_HEADER_H = 30;
const SEQ_BRANCH_DIVIDER_H = 26;
const SEQ_ITEM_ROW_H = 54;
const SEQ_FRAME_END_PAD = 14;

function parseSequenceMessageLine(text: string): {
  from: string;
  to: string;
  dashed: boolean;
  head: SequenceArrowHead;
  arrow: string;
  label: string;
} | null {
  const colonIdx = text.indexOf(":");
  if (colonIdx <= 0) return null;
  const lhs = text.slice(0, colonIdx);
  const label = text.slice(colonIdx + 1).trim();

  for (let i = 0; i < lhs.length; i++) {
    if (lhs[i] !== "-") continue;
    for (const spec of SEQUENCE_ARROWS) {
      if (!lhs.startsWith(spec.op, i)) continue;
      const from = lhs.slice(0, i).trim();
      let to = lhs.slice(i + spec.op.length).trim();
      if (to.startsWith("+") || to.startsWith("-")) to = to.slice(1).trim();
      if (
        from.length > 0 &&
        from.length <= MAX_ID_LEN &&
        to.length > 0 &&
        to.length <= MAX_ID_LEN &&
        VALID_PARTICIPANT_ID_RE.test(from) &&
        VALID_PARTICIPANT_ID_RE.test(to)
      ) {
        return { from, to, dashed: spec.dashed, head: spec.head, arrow: spec.op, label };
      }
    }
  }
  return null;
}

export function parseSequenceDiagram(lines: Array<{ text: string; lineNo: number }>): string {
  const participants = new Map<string, SequenceParticipant>();
  const items: SequenceItem[] = [];
  const frames: SequenceFrame[] = [];
  const frameStack: SequenceFrame[] = [];
  let cursorY = 0;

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
    // Match valid message lines BEFORE directive skips so participants named e.g.
    // `activateService`, `title-service`, or `deactivate-worker` are never dropped.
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
        head: parsedMsg.head,
        arrow: parsedMsg.arrow,
        yOffset: cursorY + 32,
      });
      cursorY += SEQ_ITEM_ROW_H;
      continue;
    }

    if (SEQUENCE_DIRECTIVE_RE.test(text)) continue;

    const frameStart = /^(loop|alt|opt|par|critical|break|rect)(?:\s+(.*))?$/i.exec(text);
    if (frameStart?.[1]) {
      const frame: SequenceFrame = {
        kind: frameStart[1].toLowerCase(),
        label: frameStart[2]?.trim() ?? "",
        topY: cursorY,
        bottomY: cursorY + SEQ_FRAME_HEADER_H,
        depth: frameStack.length,
        dividers: [],
      };
      cursorY += SEQ_FRAME_HEADER_H;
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
      top.dividers.push({ kind: kw, label: branchMatch[2]?.trim() ?? "", yOffset: cursorY });
      cursorY += SEQ_BRANCH_DIVIDER_H;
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
      cursorY += SEQ_FRAME_END_PAD;
      top.bottomY = Math.max(top.topY + SEQ_FRAME_HEADER_H + SEQ_FRAME_END_PAD, cursorY);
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
        yOffset: cursorY + 30,
        position: posWord.startsWith("left")
          ? "left"
          : posWord.startsWith("right")
            ? "right"
            : "over",
      });
      cursorY += SEQ_ITEM_ROW_H;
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

  return renderSequenceSvg(Array.from(participants.values()), items, frames, cursorY);
}
