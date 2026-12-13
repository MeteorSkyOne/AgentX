import {
  type EdgeStyle,
  type GraphDirection,
  type GraphEdge,
  type GraphNode,
  type NodeShape,
  renderGraphSvg,
} from "./mermaid-layout.ts";
import { DiagramRenderError } from "./svg-sanitizer.ts";

const MAX_NODES = 500;
const MAX_EDGES = 2_000;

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
      return { id: m[1], label: unquote(m[2]), shape };
    }
  }

  if (/^[A-Za-z0-9_.-]+$/.test(token)) {
    return { id: token };
  }

  throw new DiagramRenderError(
    400,
    "mermaid_syntax_error",
    `Line ${lineNo}: invalid Mermaid node syntax "${token.slice(0, 48)}"`,
  );
}

const EDGE_CONNECTOR_RE =
  /(<-->|-->|---|-\.->|-\.-|==>|\.\.>|-->)(?:\|([^|]*)\|)?|--\s+([^-\n]+?)\s+-->|-\.\s+([^.\n]+?)\s+\.->|==\s+([^=\n]+?)\s+==>/g;

export function parseFlowchart(
  direction: GraphDirection,
  lines: Array<{ text: string; lineNo: number }>,
): string {
  const nodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  let subgraphDepth = 0;

  const upsertNode = (tok: ParsedNodeToken) => {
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
    if (/^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(text)) continue;
    if (/^subgraph\b/i.test(text)) {
      subgraphDepth += 1;
      continue;
    }
    if (/^end$/i.test(text)) {
      if (subgraphDepth === 0) {
        throw new DiagramRenderError(
          400,
          "mermaid_syntax_error",
          `Line ${lineNo}: unexpected "end" without matching subgraph`,
        );
      }
      subgraphDepth -= 1;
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

      EDGE_CONNECTOR_RE.lastIndex = i;
      const m = EDGE_CONNECTOR_RE.exec(text);
      if (m && m.index === i) {
        const op = m[1] ?? "";
        const pipeLabel = m[2] ?? "";
        const midSolid = m[3] ?? "";
        const midDashed = m[4] ?? "";
        const midThick = m[5] ?? "";

        let style: EdgeStyle = "solid";
        if (op === "---" || op === "-.-") style = "open";
        else if (op === "-.->" || op === "..>" || midDashed) style = "dashed";
        else if (op === "==>" || midThick) style = "thick";

        connectors.push({
          index: i,
          length: m[0].length,
          style,
          bidirectional: op === "<-->",
          label: unquote(pipeLabel || midSolid || midDashed || midThick),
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

  if (subgraphDepth !== 0) {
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

  return renderGraphSvg(direction, Array.from(nodesMap.values()), edges);
}
