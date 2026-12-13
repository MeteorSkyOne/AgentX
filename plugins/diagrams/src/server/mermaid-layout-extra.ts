import {
  escapeXml,
  type PieSlice,
  renderMultilineText,
  type SequenceArrowHead,
  type SequenceFrame,
  type SequenceItem,
  type SequenceParticipant,
  wrapLabelLines,
} from "./mermaid-layout.ts";

function markerAttrForHead(head: SequenceArrowHead | undefined): string {
  switch (head) {
    case "open":
      return "";
    case "cross":
      return ' marker-end="url(#dgm-seq-cross)"';
    case "async":
      return ' marker-end="url(#dgm-seq-async)"';
    default:
      return ' marker-end="url(#dgm-seq-arrow)"';
  }
}

export function renderSequenceSvg(
  participants: SequenceParticipant[],
  items: SequenceItem[],
  frames: SequenceFrame[] = [],
  contentHeight?: number,
): string {
  const colW = 180;
  const boxW = 136;
  const boxH = 40;
  const rowH = 54;
  const padX = 40;
  const topY = 24;

  const width = padX * 2 + Math.max(1, participants.length) * colW;
  const bodyTop = topY + boxH + 16;
  const maxItemBottom = items.reduce(
    (max, item, idx) => Math.max(max, (item.yOffset ?? 32 + idx * rowH) + 22),
    rowH,
  );
  const maxFrameBottom = frames.reduce((max, frame) => Math.max(max, frame.bottomY), 0);
  const bodyHeight = Math.max(rowH, contentHeight ?? 0, maxItemBottom, maxFrameBottom) + 18;
  const bottomY = bodyTop + bodyHeight;
  const height = bottomY + boxH + 24;

  const xOf = new Map<string, number>();
  const partsSvg: string[] = [];
  participants.forEach((p, idx) => {
    const cx = padX + idx * colW + colW / 2;
    xOf.set(p.id, cx);
    const lines = wrapLabelLines(p.label, 18);
    const fill = p.isActor ? "#fef3c7" : "#f1f5f9";
    partsSvg.push(
      `<g data-participant-id="${escapeXml(p.id)}">`,
      `<line x1="${cx}" y1="${topY + boxH}" x2="${cx}" y2="${bottomY}" stroke="#94a3b8" stroke-dasharray="4 4" stroke-width="1.2" />`,
      `<rect x="${cx - boxW / 2}" y="${topY}" width="${boxW}" height="${boxH}" rx="6" fill="${fill}" stroke="#334155" stroke-width="1.5" />`,
      renderMultilineText(cx, topY + boxH / 2, lines, 12),
      `<rect x="${cx - boxW / 2}" y="${bottomY}" width="${boxW}" height="${boxH}" rx="6" fill="${fill}" stroke="#334155" stroke-width="1.5" />`,
      renderMultilineText(cx, bottomY + boxH / 2, lines, 12),
      `</g>`,
    );
  });

  const frameSvg: string[] = [];
  for (const frame of frames) {
    const inset = 16 + frame.depth * 14;
    const fx = inset;
    const fw = Math.max(120, width - inset * 2);
    const fy = bodyTop + frame.topY;
    const fh = Math.max(30, frame.bottomY - frame.topY);
    const badgeW = Math.max(48, frame.kind.length * 8 + 16);
    const labelText = frame.label ? `[${frame.label}]` : "";
    const dividersSvg = frame.dividers
      .map((div) => {
        const dy = bodyTop + div.yOffset;
        const divLabel = div.label ? `[${div.kind} ${div.label}]` : `[${div.kind}]`;
        return `<line x1="${fx}" y1="${dy}" x2="${fx + fw}" y2="${dy}" stroke="#64748b" stroke-dasharray="6 4" stroke-width="1.2" /><text x="${fx + 10}" y="${dy + 14}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="600" fill="#475569">${escapeXml(divLabel)}</text>`;
      })
      .join("");
    frameSvg.push(
      `<g data-sequence-frame="${escapeXml(frame.kind)}" data-frame-depth="${frame.depth}">`,
      `<rect x="${fx}" y="${fy}" width="${fw}" height="${fh}" rx="4" fill="rgba(241, 245, 249, 0.45)" stroke="#64748b" stroke-width="1.2" />`,
      `<rect x="${fx}" y="${fy}" width="${badgeW}" height="20" rx="3" fill="#e2e8f0" stroke="#64748b" stroke-width="1" />`,
      `<text x="${fx + badgeW / 2}" y="${fy + 10}" text-anchor="middle" dominant-baseline="central" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="#0f172a">${escapeXml(frame.kind)}</text>`,
      labelText
        ? `<text x="${fx + badgeW + 8}" y="${fy + 10}" dominant-baseline="central" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#334155">${escapeXml(labelText)}</text>`
        : "",
      dividersSvg,
      `</g>`,
    );
  }

  const itemSvg: string[] = [];
  items.forEach((item, idx) => {
    const y = bodyTop + (item.yOffset ?? 32 + idx * rowH);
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
    const head: SequenceArrowHead = item.head ?? "arrow";
    const marker = markerAttrForHead(head);
    const arrowAttr = item.arrow ? ` data-seq-arrow="${escapeXml(item.arrow)}"` : "";
    const meta = `data-seq-from="${escapeXml(item.from)}" data-seq-to="${escapeXml(item.to)}" data-seq-dashed="${item.dashed ? "true" : "false"}" data-seq-head="${head}"${arrowAttr}`;
    if (x1 === x2) {
      itemSvg.push(
        `<g ${meta}><path d="M ${x1} ${y - 8} L ${x1 + 44} ${y - 8} L ${x1 + 44} ${y + 12} L ${x1} ${y + 12}" fill="none" stroke="#1e293b" stroke-width="1.5"${dash}${marker} />${renderMultilineText(x1 + 48, y - 16, wrapLabelLines(item.label, 24), 12)}</g>`,
      );
    } else {
      itemSvg.push(
        `<g ${meta}><line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#1e293b" stroke-width="1.5"${dash}${marker} />${renderMultilineText((x1 + x2) / 2, y - 12, wrapLabelLines(item.label, 30), 12)}</g>`,
      );
    }
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`,
    `<defs>`,
    `<marker id="dgm-seq-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#1e293b" /></marker>`,
    `<marker id="dgm-seq-cross" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M 1 1 L 9 9 M 9 1 L 1 9" fill="none" stroke="#1e293b" stroke-width="1.8" stroke-linecap="round" /></marker>`,
    `<marker id="dgm-seq-async" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M 1 1 L 9 5 L 1 9" fill="none" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></marker>`,
    `</defs>`,
    `<rect width="100%" height="100%" fill="#ffffff" />`,
    ...frameSvg,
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
  if (title) elements.push(renderMultilineText(width / 2, 28, [title], 15, "#0f172a"));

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
