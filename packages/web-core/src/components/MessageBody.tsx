import { Component, type ReactNode } from "react";
import { useSlotStore } from "../stores/slotStore.ts";
import { parseMessageCodeBlocks } from "./markdownCodeBlocks.ts";

export {
  type MessageBodySegment,
  type MessageBodySegmentCode,
  type MessageBodySegmentText,
  parseMessageCodeBlocks,
} from "./markdownCodeBlocks.ts";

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
