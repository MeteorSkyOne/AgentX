import { Component, type ReactNode } from "react";
import { useSlotStore } from "../stores/slotStore.ts";

export interface MessageBodySegmentText {
  kind: "text";
  text: string;
}

export interface MessageBodySegmentCode {
  kind: "code";
  language: string;
  source: string;
  raw: string;
}

export type MessageBodySegment = MessageBodySegmentText | MessageBodySegmentCode;

const OPEN_FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;

export function parseMessageCodeBlocks(body: string): MessageBodySegment[] {
  if (!body.includes("```") && !body.includes("~~~")) {
    return [{ kind: "text", text: body }];
  }

  const lines = body.split("\n");
  const segments: MessageBodySegment[] = [];
  let textLines: string[] = [];

  const flushText = () => {
    if (textLines.length === 0) return;
    segments.push({ kind: "text", text: textLines.join("\n") });
    textLines = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const openMatch = OPEN_FENCE_RE.exec(line);
    if (!openMatch?.[1]) {
      textLines.push(line);
      i += 1;
      continue;
    }

    const fence = openMatch[1];
    const fenceChar = fence[0] ?? "`";
    const info = (openMatch[2] ?? "").trim();
    // CommonMark: backtick fence info strings cannot contain backticks
    if (fenceChar === "`" && info.includes("`")) {
      textLines.push(line);
      i += 1;
      continue;
    }

    const language = (info.split(/\s+/)[0] ?? "").toLowerCase();
    const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fence.length},}[ \\t]*\\r?$`);

    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (closeRe.test(lines[j] ?? "")) {
        closeIdx = j;
        break;
      }
    }

    if (closeIdx === -1) {
      // Unclosed fence: keep as plain text
      textLines.push(line);
      i += 1;
      continue;
    }

    flushText();
    const source = lines.slice(i + 1, closeIdx).join("\n");
    const raw = lines.slice(i, closeIdx + 1).join("\n");
    segments.push({ kind: "code", language, source, raw });
    i = closeIdx + 1;
  }

  flushText();
  return segments;
}

class CodeBlockErrorBoundary extends Component<
  { fallback: string; children: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return (
        <pre
          style={{
            margin: "6px 0",
            padding: 8,
            borderRadius: 6,
            background: "#f3f4f6",
            overflowX: "auto",
            fontSize: 12,
          }}
        >
          <code>{this.props.fallback}</code>
        </pre>
      );
    }
    return this.props.children;
  }
}

export interface MessageBodyProps {
  body: string;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export function MessageBody({
  body,
  token = null,
  orgId = null,
  projectId = null,
}: MessageBodyProps) {
  const codeBlockSlots = useSlotStore((s) => s.slots["markdown.codeBlocks"]);
  if (codeBlockSlots.length === 0 || (!body.includes("```") && !body.includes("~~~"))) {
    return <div style={{ whiteSpace: "pre-wrap" }}>{body}</div>;
  }

  const slotByLang = new Map(codeBlockSlots.map((entry) => [entry.id.toLowerCase(), entry]));
  const segments = parseMessageCodeBlocks(body);
  const hasMatchedBlock = segments.some(
    (seg) => seg.kind === "code" && seg.language !== "" && slotByLang.has(seg.language),
  );
  if (!hasMatchedBlock) {
    return <div style={{ whiteSpace: "pre-wrap" }}>{body}</div>;
  }

  const keyCounts = new Map<string, number>();
  const nextKey = (prefix: string, content: string): string => {
    const base = `${prefix}-${content.length}-${content.slice(0, 24)}`;
    const count = (keyCounts.get(base) ?? 0) + 1;
    keyCounts.set(base, count);
    return `${base}#${count}`;
  };

  return (
    <div style={{ display: "grid", gap: 6 }}>
      {segments.map((seg) => {
        if (seg.kind === "text") {
          if (!seg.text) return null;
          return (
            <div key={nextKey("t", seg.text)} style={{ whiteSpace: "pre-wrap" }}>
              {seg.text}
            </div>
          );
        }
        const entry = seg.language ? slotByLang.get(seg.language) : undefined;
        if (!entry) {
          return (
            <div key={nextKey(`c-${seg.language}`, seg.raw)} style={{ whiteSpace: "pre-wrap" }}>
              {seg.raw}
            </div>
          );
        }
        const SlotComponent = entry.component;
        return (
          <CodeBlockErrorBoundary key={nextKey(`s-${entry.id}`, seg.source)} fallback={seg.source}>
            <SlotComponent
              language={seg.language}
              source={seg.source}
              token={token}
              orgId={orgId}
              projectId={projectId}
            />
          </CodeBlockErrorBoundary>
        );
      })}
    </div>
  );
}
