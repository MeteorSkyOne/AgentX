export type GraphDirection = "TD" | "TB" | "BT" | "LR" | "RL";
export type NodeShape = "rect" | "round" | "diamond" | "circle" | "stadium" | "subroutine";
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

export interface SequenceParticipant {
  id: string;
  label: string;
  isActor: boolean;
}

export interface SequenceItem {
  kind: "message" | "note";
  from: string;
  to: string;
  label: string;
  dashed: boolean;
  position?: "left" | "right" | "over";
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

function wrapLabelLines(label: string, maxChars = 24): string[] {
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

function renderMultilineText(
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
): string {
  const horizontal = direction === "LR" || direction === "RL";
  const reversed = direction === "BT" || direction === "RL";

  // Assign topological layers with cycle protection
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
  // Place any cycle members deterministically
  let fallbackLayer = 0;
  for (const n of nodes) {
    if (!layerOf.has(n.id)) {
      layerOf.set(n.id, fallbackLayer++);
    }
  }

  const maxLayer = Math.max(0, ...layerOf.values());
  const layers: GraphNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodes) {
    const rawL = layerOf.get(n.id) ?? 0;
    const finalL = reversed ? maxLayer - rawL : rawL;
    layers[finalL]?.push(n);
  }

  const boxW = 168;
  const boxH = 54;
  const gapX = horizontal ? 84 : 44;
  const gapY = horizontal ? 44 : 74;
  const pad = 36;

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
        const startY = (height - totalH) / 2;
        const cx = pad + lIdx * (boxW + gapX) + boxW / 2;
        const cy = startY + i * (boxH + gapY) + boxH / 2;
        pos.set(node.id, { cx, cy, w: boxW, h: boxH });
      } else {
        const totalW = row.length * boxW + Math.max(0, row.length - 1) * gapX;
        const startX = (width - totalW) / 2;
        const cx = startX + i * (boxW + gapX) + boxW / 2;
        const cy = pad + lIdx * (boxH + gapY) + boxH / 2;
        pos.set(node.id, { cx, cy, w: boxW, h: boxH });
      }
    }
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
    ...edgeSvg,
    ...nodeSvg,
    `</svg>`,
  ].join("");
}

export function renderSequenceSvg(
  participants: SequenceParticipant[],
  items: SequenceItem[],
): string {
  const colW = 180;
  const boxW = 136;
  const boxH = 40;
  const rowH = 52;
  const padX = 36;
  const topY = 24;

  const width = padX * 2 + Math.max(1, participants.length) * colW;
  const bodyHeight = Math.max(1, items.length) * rowH + 36;
  const bottomY = topY + boxH + bodyHeight;
  const height = bottomY + boxH + 24;

  const xOf = new Map<string, number>();
  const partsSvg: string[] = [];
  participants.forEach((p, idx) => {
    const cx = padX + idx * colW + colW / 2;
    xOf.set(p.id, cx);
    const lines = wrapLabelLines(p.label, 18);
    const fill = p.isActor ? "#fef3c7" : "#f1f5f9";
    partsSvg.push(
      `<line x1="${cx}" y1="${topY + boxH}" x2="${cx}" y2="${bottomY}" stroke="#94a3b8" stroke-dasharray="4 4" stroke-width="1.2" />`,
      `<rect x="${cx - boxW / 2}" y="${topY}" width="${boxW}" height="${boxH}" rx="6" fill="${fill}" stroke="#334155" stroke-width="1.5" />`,
      renderMultilineText(cx, topY + boxH / 2, lines, 12),
      `<rect x="${cx - boxW / 2}" y="${bottomY}" width="${boxW}" height="${boxH}" rx="6" fill="${fill}" stroke="#334155" stroke-width="1.5" />`,
      renderMultilineText(cx, bottomY + boxH / 2, lines, 12),
    );
  });

  const itemSvg: string[] = [];
  items.forEach((item, idx) => {
    const y = topY + boxH + 30 + idx * rowH;
    const x1 = xOf.get(item.from) ?? padX + colW / 2;
    const x2 = xOf.get(item.to) ?? x1;
    if (item.kind === "note") {
      const nx =
        item.position === "left" ? x1 - 80 : item.position === "right" ? x1 + 80 : (x1 + x2) / 2;
      const nw = Math.max(120, Math.abs(x2 - x1) + 48);
      itemSvg.push(
        `<rect x="${nx - nw / 2}" y="${y - 16}" width="${nw}" height="32" rx="4" fill="#fef9c3" stroke="#ca8a04" stroke-width="1.2" />`,
        renderMultilineText(nx, y, wrapLabelLines(item.label, 28), 11, "#713f12"),
      );
      return;
    }
    const dash = item.dashed ? ' stroke-dasharray="6 4"' : "";
    if (x1 === x2) {
      itemSvg.push(
        `<path d="M ${x1} ${y - 8} L ${x1 + 44} ${y - 8} L ${x1 + 44} ${y + 12} L ${x1} ${y + 12}" fill="none" stroke="#1e293b" stroke-width="1.5"${dash} marker-end="url(#dgm-seq-arrow)" />`,
        renderMultilineText(x1 + 48, y - 16, wrapLabelLines(item.label, 24), 12),
      );
    } else {
      itemSvg.push(
        `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#1e293b" stroke-width="1.5"${dash} marker-end="url(#dgm-seq-arrow)" />`,
        renderMultilineText((x1 + x2) / 2, y - 12, wrapLabelLines(item.label, 30), 12),
      );
    }
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`,
    `<defs><marker id="dgm-seq-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#1e293b" /></marker></defs>`,
    `<rect width="100%" height="100%" fill="#ffffff" />`,
    ...partsSvg,
    ...itemSvg,
    `</svg>`,
  ].join("");
}

const PIE_COLORS = [
  "#2563eb",
  "#0891b2",
  "#16a34a",
  "#d97706",
  "#dc2626",
  "#7c3aed",
  "#db2777",
  "#475569",
];

export function renderPieSvg(title: string, slices: PieSlice[]): string {
  const total = slices.reduce((sum, s) => sum + s.value, 0);
  const cx = 140;
  const cy = title ? 164 : 140;
  const r = 100;
  const width = 460;
  const height = Math.max(cy + r + 32, 60 + slices.length * 26 + 32);

  const elements: string[] = [];
  if (title) {
    elements.push(renderMultilineText(width / 2, 28, [title], 15, "#0f172a"));
  }

  let angle = -Math.PI / 2;
  slices.forEach((slice, idx) => {
    const color = PIE_COLORS[idx % PIE_COLORS.length] ?? "#2563eb";
    const frac = total > 0 ? slice.value / total : 0;
    const sweep = frac * Math.PI * 2;
    if (slices.length === 1 || frac >= 0.9999) {
      elements.push(
        `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" stroke="#ffffff" stroke-width="2" />`,
      );
    } else if (sweep > 0) {
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(angle + sweep);
      const y2 = cy + r * Math.sin(angle + sweep);
      const largeArc = sweep > Math.PI ? 1 : 0;
      elements.push(
        `<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${color}" stroke="#ffffff" stroke-width="2" />`,
      );
    }
    angle += sweep;

    const ly = (title ? 68 : 48) + idx * 26;
    const pct = total > 0 ? `${Math.round(frac * 100)}%` : "0%";
    elements.push(
      `<rect x="272" y="${ly - 7}" width="14" height="14" rx="3" fill="${color}" />`,
      `<text x="294" y="${ly}" dominant-baseline="central" font-family="system-ui, -apple-system, sans-serif" font-size="12" fill="#1e293b">${escapeXml(slice.label)} (${pct})</text>`,
    );
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`,
    `<rect width="100%" height="100%" fill="#ffffff" />`,
    ...elements,
    `</svg>`,
  ].join("");
}
