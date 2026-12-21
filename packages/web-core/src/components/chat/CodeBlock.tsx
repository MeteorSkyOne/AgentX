import { Check, Copy } from "lucide-react";
import { Component, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useLayoutStore } from "../../stores/layoutStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { copyTextToClipboard } from "../../ui/clipboard.ts";
import {
  ensurePrismLanguage,
  loadPrismBundle,
  normalizeCodeLanguage,
  type PrismBundle,
} from "./markdownPlugins.ts";

class CodeBlockSlotErrorBoundary extends Component<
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
        <pre className="my-2 overflow-x-auto rounded-md border border-border bg-muted/60 p-3 text-xs">
          <code>{this.props.fallback}</code>
        </pre>
      );
    }
    return this.props.children;
  }
}

export interface CodeBlockProps {
  block?: boolean;
  className?: string;
  children?: ReactNode;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export function CodeBlock({
  block = false,
  className,
  children,
  token = null,
  orgId = null,
  projectId = null,
}: CodeBlockProps) {
  const codeBlockSlots = useSlotStore((s) => s.slots["markdown.codeBlocks"]);
  const match = /\blanguage-([^\s]+)/.exec(className || "");

  if (!match && !block) {
    return <code className={className}>{children}</code>;
  }

  const displayLanguage = (match?.[1] ?? "").trim().toLowerCase();
  const language = normalizeCodeLanguage(displayLanguage);
  const code = codeBlockText(children).replace(/\n$/, "");

  const matchedSlot = codeBlockSlots.find(
    (entry) => entry.id.toLowerCase() === language || entry.id.toLowerCase() === displayLanguage,
  );
  if (matchedSlot) {
    const SlotComponent = matchedSlot.component;
    return (
      <CodeBlockSlotErrorBoundary fallback={code}>
        <SlotComponent
          language={language}
          source={code}
          token={token}
          orgId={orgId}
          projectId={projectId}
        />
      </CodeBlockSlotErrorBoundary>
    );
  }

  return (
    <FencedCodeBlock
      language={language === "text" ? "" : language}
      displayLanguage={displayLanguage || language}
      code={code}
    />
  );
}

function codeBlockText(children: ReactNode): string {
  if (Array.isArray(children)) {
    return children.map(codeBlockText).join("");
  }
  if (children === null || children === undefined) {
    return "";
  }
  return String(children);
}

function FencedCodeBlock({
  language,
  displayLanguage,
  code,
}: {
  language: string;
  displayLanguage: string;
  code: string;
}) {
  const [copied, setCopied] = useState(false);
  const [prism, setPrism] = useState<PrismBundle | null>(null);
  const theme = useLayoutStore((s) => s.theme);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadPrismBundle().then(async (bundle) => {
      if (language) {
        await ensurePrismLanguage(bundle.SyntaxHighlighter, language);
      }
      if (!cancelled) {
        setPrism(bundle);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [language]);

  const handleCopy = useCallback(async () => {
    try {
      await copyTextToClipboard(code);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Ignore clipboard permission errors
    }
  }, [code]);

  const Highlighter = prism?.SyntaxHighlighter;
  const codeStyle = prism?.styles[theme];

  return (
    <div
      className="not-prose group/code relative my-2 min-w-0 w-full max-w-full overflow-hidden rounded-md border border-border bg-muted/60 dark:bg-sidebar"
      data-testid="code-block-shell"
    >
      <div className="flex items-center justify-between px-3 pt-2">
        {displayLanguage ? (
          <span className="text-xs text-muted-foreground">{displayLanguage}</span>
        ) : (
          <span />
        )}
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="rounded p-1 text-muted-foreground opacity-100 transition-opacity hover:text-foreground md:opacity-0 md:group-hover/code:opacity-100"
          aria-label="Copy code"
          title="Copy code"
        >
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </button>
      </div>
      <div className="min-w-0 w-full max-w-full overflow-x-auto" data-testid="code-block">
        {Highlighter && codeStyle ? (
          <Highlighter
            language={language || undefined}
            style={codeStyle}
            PreTag="div"
            codeTagProps={{
              style: {
                background: "transparent",
                borderRadius: 0,
                fontSize: "inherit",
                fontWeight: "inherit",
                overflowWrap: "normal",
                padding: 0,
                whiteSpace: "pre",
                wordBreak: "normal",
              },
            }}
            customStyle={{
              background: "transparent",
              margin: 0,
              minWidth: "max-content",
              overflowWrap: "normal",
              whiteSpace: "pre",
              wordBreak: "normal",
            }}
            wrapLongLines={false}
          >
            {code}
          </Highlighter>
        ) : (
          <pre className="m-0 min-w-max p-3 font-mono text-sm">
            <code>{code}</code>
          </pre>
        )}
      </div>
    </div>
  );
}
