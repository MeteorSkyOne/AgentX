import {
  type EdgeStyle,
  type GraphDirection,
  type GraphEdge,
  type GraphNode,
  type GraphSubgraph,
  type NodeShape,
  renderGraphSvg,
} from "./mermaid-layout.ts";
import { DiagramRenderError } from "./svg-sanitizer.ts";

const MAX_NODES = 500;
const MAX_EDGES = 2_000;
const MAX_NODE_ID_LENGTH = 128;
const MAX_LABEL_LENGTH = 512;
const MAX_STATEMENT_LENGTH = 4_096;

interface ParsedNodeToken {
  id: string;
  label?: string;
  shape?: NodeShape;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function assertBoundedIdAndLabel(id: string, label: string | undefined, lineNo: number): void {
  if (id.length > MAX_NODE_ID_LENGTH) {
    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      `Line ${lineNo}: node identifier exceeds maximum length of ${MAX_NODE_ID_LENGTH} characters`,
    );
  }
  if (label !== undefined && label.length > MAX_LABEL_LENGTH) {
    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      `Line ${lineNo}: node label exceeds maximum length of ${MAX_LABEL_LENGTH} characters`,
    );
  }
}

function parseNodeToken(raw: string, lineNo: number): ParsedNodeToken {
  const token = raw.trim();
  if (!token) {
    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      `Line ${lineNo}: expected node identifier`,
    );
  }

  const shapePatterns: Array<{ re: RegExp; shape: NodeShape }> = [
    { re: /^([A-Za-z0-9_.-]+)\s*\(\(([\s\S]+)\)\)$/, shape: "circle" },
    { re: /^([A-Za-z0-9_.-]+)\s*\(\[([\s\S]+)\]\)$/, shape: "stadium" },
    { re: /^([A-Za-z0-9_.-]+)\s*\[\[([\s\S]+)\]\]$/, shape: "subroutine" },
    { re: /^([A-Za-z0-9_.-]+)\s*\[\(([\s\S]+)\)\]$/, shape: "round" },
    { re: /^([A-Za-z0-9_.-]+)\s*\[([\s\S]+)\]$/, shape: "rect" },
    { re: /^([A-Za-z0-9_.-]+)\s*\(([\s\S]+)\)$/, shape: "round" },
    { re: /^([A-Za-z0-9_.-]+)\s*\{([\s\S]+)\}$/, shape: "diamond" },
  ];

  for (const { re, shape } of shapePatterns) {
    const m = re.exec(token);
    if (m?.[1] && m[2] !== undefined) {
      const label = unquote(m[2]);
      assertBoundedIdAndLabel(m[1], label, lineNo);
      return { id: m[1], label, shape };
    }
  }

  if (/^[A-Za-z0-9_.-]+$/.test(token)) {
    assertBoundedIdAndLabel(token, undefined, lineNo);
    return { id: token };
  }

  throw new DiagramRenderError(
    400,
    "mermaid_syntax_error",
    `Line ${lineNo}: invalid Mermaid node syntax "${token.slice(0, 48)}"`,
  );
}

// Sticky (/y) regex guarantees O(1) anchored matching at index `i` (strictly O(n) total scan).
const EDGE_CONNECTOR_STICKY_RE =
  /(<-->|-->|---|-\.->|-\.-|==>|\.\.>)(?:\|([^|\n]*)\|)?|--\s+([^-\n]+?)\s+-->|-\.\s+([^.\n]+?)\s+\.->|==\s+([^=\n]+?)\s+==>/y;

function parseSubgraphHeader(text: string, index: number): { id: string; title: string } {
  const rest = text.replace(/^subgraph\b/i, "").trim();
  if (!rest) return { id: `sg_${index}`, title: `Subgraph ${index}` };
  const idAndBracket = /^([A-Za-z0-9_.-]+)\s*\[([^\]]+)\]$/.exec(rest);
  if (idAndBracket?.[1] && idAndBracket[2]) {
    return { id: idAndBracket[1], title: unquote(idAndBracket[2]) };
  }
  const clean = unquote(rest);
  return { id: `sg_${index}`, title: clean.slice(0, MAX_LABEL_LENGTH) };
}

export function parseFlowchart(
  direction: GraphDirection,
  lines: Array<{ text: string; lineNo: number }>,
): string {
  const nodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const subgraphs: GraphSubgraph[] = [];
  const subgraphStack: GraphSubgraph[] = [];

  const upsertNode = (tok: ParsedNodeToken) => {
    for (const sg of subgraphStack) {
      if (!sg.nodeIds.includes(tok.id)) sg.nodeIds.push(tok.id);
    }
    const existing = nodesMap.get(tok.id);
    if (existing) {
      if (tok.label !== undefined) existing.label = tok.label;
      if (tok.shape !== undefined) existing.shape = tok.shape;
      return;
    }
    if (nodesMap.size >= MAX_NODES) {
      throw new DiagramRenderError(
        400,
        "diagram_complexity_limit",
        `Flowchart exceeds maximum of ${MAX_NODES} nodes`,
      );
    }
    nodesMap.set(tok.id, {
      id: tok.id,
      label: tok.label ?? tok.id,
      shape: tok.shape ?? "rect",
    });
  };

  for (const { text, lineNo } of lines) {
    if (text.length > MAX_STATEMENT_LENGTH) {
      throw new DiagramRenderError(
        400,
        "mermaid_syntax_error",
        `Line ${lineNo}: flowchart statement exceeds maximum length of ${MAX_STATEMENT_LENGTH} characters`,
      );
    }
    if (/^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(text)) continue;
    if (/^subgraph\b/i.test(text)) {
      const { id, title } = parseSubgraphHeader(text, subgraphs.length + 1);
      const sg: GraphSubgraph = { id, title, nodeIds: [] };
      subgraphs.push(sg);
      subgraphStack.push(sg);
      continue;
    }
    if (/^end$/i.test(text)) {
      if (subgraphStack.length === 0) {
        throw new DiagramRenderError(
          400,
          "mermaid_syntax_error",
          `Line ${lineNo}: unexpected "end" without matching subgraph`,
        );
      }
      subgraphStack.pop();
      continue;
    }

    const connectors: Array<{
      index: number;
      length: number;
      style: EdgeStyle;
      bidirectional: boolean;
      label: string;
    }> = [];

    let depth = 0;
    let inQuote: '"' | "'" | null = null;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        continue;
      }
      if (ch === "[" || ch === "(" || ch === "{") {
        depth += 1;
        continue;
      }
      if (ch === "]" || ch === ")" || ch === "}") {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (depth > 0) continue;
      if (ch !== "-" && ch !== "=" && ch !== "<" && ch !== ".") continue;

      EDGE_CONNECTOR_STICKY_RE.lastIndex = i;
      const m = EDGE_CONNECTOR_STICKY_RE.exec(text);
      if (m) {
        const op = m[1] ?? "";
        const pipeLabel = m[2] ?? "";
        const midSolid = m[3] ?? "";
        const midDashed = m[4] ?? "";
        const midThick = m[5] ?? "";
        const edgeLabel = unquote(pipeLabel || midSolid || midDashed || midThick);
        if (edgeLabel.length > MAX_LABEL_LENGTH) {
          throw new DiagramRenderError(
            400,
            "mermaid_syntax_error",
            `Line ${lineNo}: edge label exceeds maximum length of ${MAX_LABEL_LENGTH} characters`,
          );
        }

        let style: EdgeStyle = "solid";
        if (op === "---" || op === "-.-") style = "open";
        else if (op === "-.->" || op === "..>" || midDashed) style = "dashed";
        else if (op === "==>" || midThick) style = "thick";

        connectors.push({
          index: i,
          length: m[0].length,
          style,
          bidirectional: op === "<-->",
          label: edgeLabel,
        });
        i += m[0].length - 1;
      }
    }

    if (inQuote || depth !== 0) {
      throw new DiagramRenderError(
        400,
        "mermaid_syntax_error",
        `Line ${lineNo}: unclosed bracket or quote in Mermaid flowchart`,
      );
    }

    if (connectors.length === 0) {
      upsertNode(parseNodeToken(text, lineNo));
      continue;
    }

    const segments: string[] = [];
    let cursor = 0;
    for (const c of connectors) {
      segments.push(text.slice(cursor, c.index).trim());
      cursor = c.index + c.length;
    }
    segments.push(text.slice(cursor).trim());

    const parsedNodes = segments.map((seg) => parseNodeToken(seg, lineNo));
    for (const pn of parsedNodes) upsertNode(pn);

    for (let i = 0; i < connectors.length; i++) {
      const fromNode = parsedNodes[i];
      const toNode = parsedNodes[i + 1];
      const conn = connectors[i];
      if (!fromNode || !toNode || !conn) continue;
      if (edges.length >= MAX_EDGES) {
        throw new DiagramRenderError(
          400,
          "diagram_complexity_limit",
          `Flowchart exceeds maximum of ${MAX_EDGES} edges`,
        );
      }
      edges.push({
        from: fromNode.id,
        to: toNode.id,
        label: conn.label,
        style: conn.style,
        bidirectional: conn.bidirectional,
      });
    }
  }

  if (subgraphStack.length !== 0) {
    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      "Unclosed subgraph block in Mermaid flowchart",
    );
  }
  if (nodesMap.size === 0) {
    throw new DiagramRenderError(
      400,
      "mermaid_syntax_error",
      "Mermaid flowchart contains no nodes",
    );
  }

  return renderGraphSvg(direction, Array.from(nodesMap.values()), edges, subgraphs);
}
