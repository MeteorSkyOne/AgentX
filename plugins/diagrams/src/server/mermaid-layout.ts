export type GraphDirection = "TD" | "TB" | "BT" | "LR" | "RL";
export type NodeShape =
  | "rect"
  | "round"
  | "diamond"
  | "circle"
  | "stadium"
  | "subroutine"
  | "start"
  | "end";
export type EdgeStyle = "solid" | "dashed" | "thick" | "open";

export interface GraphNode {
  id: string;
  label: string;
  shape: NodeShape;
}

export interface GraphEdge {
  from: string;
  to: string;
  label: string;
  style: EdgeStyle;
  bidirectional?: boolean;
}

export interface GraphSubgraph {
  id: string;
  title: string;
  nodeIds: string[];
}

export interface SequenceParticipant {
  id: string;
  label: string;
  isActor: boolean;
}

export type SequenceArrowHead = "arrow" | "open" | "cross" | "async";

export interface SequenceItem {
  kind: "message" | "note";
  from: string;
  to: string;
  label: string;
  dashed: boolean;
  head?: SequenceArrowHead;
  arrow?: string;
  yOffset?: number;
  position?: "left" | "right" | "over";
}

export interface SequenceFrameDivider {
  kind: string;
  label: string;
  yOffset: number;
}

export interface SequenceFrame {
  kind: string;
  label: string;
  topY: number;
  bottomY: number;
  depth: number;
  dividers: SequenceFrameDivider[];
}

export interface PieSlice {
  label: string;
  value: number;
}

export function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function wrapLabelLines(label: string, maxChars = 24): string[] {
  const normalized = label.replace(/<br\s*\/?>/gi, "\n").trim();
  if (!normalized) return [""];
  const result: string[] = [];
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trim();
    if (line.length <= maxChars) {
      result.push(line);
      continue;
    }
    let current = "";
    for (const word of line.split(/\s+/)) {
      if (!current) {
        current = word.slice(0, maxChars);
      } else if (current.length + 1 + word.length <= maxChars) {
        current = `${current} ${word}`;
      } else {
        result.push(current);
        current = word.slice(0, maxChars);
      }
    }
    if (current) result.push(current);
  }
  return result.slice(0, 4);
}

export function renderMultilineText(
  x: number,
  y: number,
  lines: string[],
  fontSize = 13,
  fill = "#111827",
): string {
  const lineHeight = fontSize + 4;
  const startY = y - ((lines.length - 1) * lineHeight) / 2;
  const tspans = lines
    .map(
      (line, idx) =>
        `<tspan x="${x}" y="${(startY + idx * lineHeight).toFixed(1)}" dominant-baseline="central">${escapeXml(line)}</tspan>`,
    )
    .join("");
  return `<text text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="${fontSize}" fill="${fill}">${tspans}</text>`;
}

export function renderGraphSvg(
  direction: GraphDirection,
  nodes: GraphNode[],
  edges: GraphEdge[],
  subgraphs: GraphSubgraph[] = [],
): string {
  const horizontal = direction === "LR" || direction === "RL";
  const reversed = direction === "BT" || direction === "RL";

  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of edges) {
    if (e.from === e.to) continue;
    adj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const layerOf = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      layerOf.set(n.id, 0);
      queue.push(n.id);
    }
  }
  const visited = new Set<string>(queue);
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    if (!u) continue;
    const baseLayer = layerOf.get(u) ?? 0;
    for (const v of adj.get(u) ?? []) {
      const nextLayer = baseLayer + 1;
      if (nextLayer > (layerOf.get(v) ?? -1) && nextLayer < nodes.length) {
        layerOf.set(v, nextLayer);
      }
      const rem = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, rem);
      if (rem <= 0 && !visited.has(v)) {
        visited.add(v);
        queue.push(v);
      }
    }
  }
  let fallbackLayer = 0;
  for (const n of nodes) {
    if (!layerOf.has(n.id)) layerOf.set(n.id, fallbackLayer++);
  }

  const maxLayer = Math.max(0, ...layerOf.values());
  const layers: GraphNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodes) {
    const rawL = layerOf.get(n.id) ?? 0;
    layers[reversed ? maxLayer - rawL : rawL]?.push(n);
  }

  const boxW = 168;
  const boxH = 54;
  const gapX = horizontal ? 84 : 44;
  const gapY = horizontal ? 44 : 74;
  const pad = subgraphs.length > 0 ? 52 : 36;

  const maxPerLayer = Math.max(1, ...layers.map((l) => l.length));
  const width = horizontal
    ? pad * 2 + layers.length * boxW + Math.max(0, layers.length - 1) * gapX
    : pad * 2 + maxPerLayer * boxW + Math.max(0, maxPerLayer - 1) * gapX;
  const height = horizontal
    ? pad * 2 + maxPerLayer * boxH + Math.max(0, maxPerLayer - 1) * gapY
    : pad * 2 + layers.length * boxH + Math.max(0, layers.length - 1) * gapY;

  const pos = new Map<string, { cx: number; cy: number; w: number; h: number }>();
  for (let lIdx = 0; lIdx < layers.length; lIdx++) {
    const row = layers[lIdx] ?? [];
    for (let i = 0; i < row.length; i++) {
      const node = row[i];
      if (!node) continue;
      if (horizontal) {
        const totalH = row.length * boxH + Math.max(0, row.length - 1) * gapY;
        const cx = pad + lIdx * (boxW + gapX) + boxW / 2;
        const cy = (height - totalH) / 2 + i * (boxH + gapY) + boxH / 2;
        pos.set(node.id, { cx, cy, w: boxW, h: boxH });
      } else {
        const totalW = row.length * boxW + Math.max(0, row.length - 1) * gapX;
        const cx = (width - totalW) / 2 + i * (boxW + gapX) + boxW / 2;
        const cy = pad + lIdx * (boxH + gapY) + boxH / 2;
        pos.set(node.id, { cx, cy, w: boxW, h: boxH });
      }
    }
  }

  const subgraphSvg: string[] = [];
  for (const sg of subgraphs) {
    const memberPos = sg.nodeIds.map((id) => pos.get(id)).filter((p) => p !== undefined);
    if (memberPos.length === 0) continue;
    const minX = Math.min(...memberPos.map((p) => p.cx - p.w / 2)) - 18;
    const maxX = Math.max(...memberPos.map((p) => p.cx + p.w / 2)) + 18;
    const minY = Math.min(...memberPos.map((p) => p.cy - p.h / 2)) - 28;
    const maxY = Math.max(...memberPos.map((p) => p.cy + p.h / 2)) + 18;
    subgraphSvg.push(
      `<g data-subgraph-id="${escapeXml(sg.id)}"><rect x="${minX}" y="${minY}" width="${maxX - minX}" height="${maxY - minY}" rx="8" fill="#f8fafc" stroke="#94a3b8" stroke-dasharray="5 3" stroke-width="1.2" /><text x="${minX + 10}" y="${minY + 16}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="600" fill="#475569">${escapeXml(sg.title)}</text></g>`,
    );
  }

  const edgeSvg: string[] = [];
  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const strokeW = e.style === "thick" ? 2.5 : 1.5;
    const dash = e.style === "dashed" ? ' stroke-dasharray="6 4"' : "";
    const markerEnd = e.style === "open" ? "" : ' marker-end="url(#dgm-arrow)"';
    const markerStart = e.bidirectional ? ' marker-start="url(#dgm-arrow-rev)"' : "";

    let pathD: string;
    let lx: number;
    let ly: number;
    if (e.from === e.to) {
      const rx = a.cx + a.w / 2;
      pathD = `M ${rx} ${a.cy - 10} C ${rx + 42} ${a.cy - 34}, ${rx + 42} ${a.cy + 34}, ${rx} ${a.cy + 10}`;
      lx = rx + 36;
      ly = a.cy;
    } else if (horizontal) {
      const forward = b.cx >= a.cx;
      const sx = forward ? a.cx + a.w / 2 : a.cx - a.w / 2;
      const ex = forward ? b.cx - b.w / 2 : b.cx + b.w / 2;
      const mx = (sx + ex) / 2;
      pathD = `M ${sx} ${a.cy} C ${mx} ${a.cy}, ${mx} ${b.cy}, ${ex} ${b.cy}`;
      lx = mx;
      ly = (a.cy + b.cy) / 2 - 8;
    } else {
      const down = b.cy >= a.cy;
      const sy = down ? a.cy + a.h / 2 : a.cy - a.h / 2;
      const ey = down ? b.cy - b.h / 2 : b.cy + b.h / 2;
      const my = (sy + ey) / 2;
      pathD = `M ${a.cx} ${sy} C ${a.cx} ${my}, ${b.cx} ${my}, ${b.cx} ${ey}`;
      lx = (a.cx + b.cx) / 2;
      ly = my - 6;
    }

    edgeSvg.push(
      `<path d="${pathD}" fill="none" stroke="#475569" stroke-width="${strokeW}"${dash}${markerStart}${markerEnd} />`,
    );
    if (e.label) {
      const lines = wrapLabelLines(e.label, 20);
      const pillW = Math.min(160, Math.max(44, Math.max(...lines.map((l) => l.length)) * 7 + 14));
      const pillH = lines.length * 16 + 6;
      edgeSvg.push(
        `<rect x="${(lx - pillW / 2).toFixed(1)}" y="${(ly - pillH / 2).toFixed(1)}" width="${pillW}" height="${pillH}" rx="4" fill="#ffffff" stroke="#cbd5e1" stroke-width="1" />`,
        renderMultilineText(lx, ly, lines, 11, "#334155"),
      );
    }
  }

  const nodeSvg: string[] = [];
  for (const n of nodes) {
    const p = pos.get(n.id);
    if (!p) continue;
    const x = p.cx - p.w / 2;
    const y = p.cy - p.h / 2;
    const lines = wrapLabelLines(n.label, 22);
    let shapeEl: string;
    if (n.shape === "start") {
      shapeEl = `<circle cx="${p.cx}" cy="${p.cy}" r="14" fill="#1e293b" stroke="#0f172a" stroke-width="1.5" />`;
      nodeSvg.push(`<g data-node-id="${escapeXml(n.id)}">${shapeEl}</g>`);
      continue;
    }
    if (n.shape === "end") {
      shapeEl = `<g><circle cx="${p.cx}" cy="${p.cy}" r="16" fill="#ffffff" stroke="#0f172a" stroke-width="2" /><circle cx="${p.cx}" cy="${p.cy}" r="9" fill="#0f172a" /></g>`;
      nodeSvg.push(`<g data-node-id="${escapeXml(n.id)}">${shapeEl}</g>`);
      continue;
    }
    if (n.shape === "diamond") {
      const pts = `${p.cx},${y - 4} ${x + p.w + 4},${p.cy} ${p.cx},${y + p.h + 4} ${x - 4},${p.cy}`;
      shapeEl = `<polygon points="${pts}" fill="#eff6ff" stroke="#2563eb" stroke-width="1.5" />`;
    } else if (n.shape === "circle") {
      const r = Math.min(p.w, p.h) / 2 + 4;
      shapeEl = `<circle cx="${p.cx}" cy="${p.cy}" r="${r}" fill="#ecfeff" stroke="#0891b2" stroke-width="1.5" />`;
    } else if (n.shape === "stadium" || n.shape === "round") {
      const rx = n.shape === "stadium" ? p.h / 2 : 12;
      shapeEl = `<rect x="${x}" y="${y}" width="${p.w}" height="${p.h}" rx="${rx}" fill="#f8fafc" stroke="#334155" stroke-width="1.5" />`;
    } else if (n.shape === "subroutine") {
      shapeEl = `<g><rect x="${x}" y="${y}" width="${p.w}" height="${p.h}" rx="4" fill="#f8fafc" stroke="#334155" stroke-width="1.5" /><line x1="${x + 10}" y1="${y}" x2="${x + 10}" y2="${y + p.h}" stroke="#334155" stroke-width="1.2" /><line x1="${x + p.w - 10}" y1="${y}" x2="${x + p.w - 10}" y2="${y + p.h}" stroke="#334155" stroke-width="1.2" /></g>`;
    } else {
      shapeEl = `<rect x="${x}" y="${y}" width="${p.w}" height="${p.h}" rx="6" fill="#ffffff" stroke="#334155" stroke-width="1.5" />`;
    }
    nodeSvg.push(
      `<g data-node-id="${escapeXml(n.id)}">${shapeEl}${renderMultilineText(p.cx, p.cy, lines)}</g>`,
    );
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`,
    `<defs>`,
    `<marker id="dgm-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#475569" /></marker>`,
    `<marker id="dgm-arrow-rev" viewBox="0 0 10 10" refX="1" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 10 1 L 0 5 L 10 9 z" fill="#475569" /></marker>`,
    `</defs>`,
    `<rect width="100%" height="100%" fill="#ffffff" />`,
    ...subgraphSvg,
    ...edgeSvg,
    ...nodeSvg,
    `</svg>`,
  ].join("");
}
