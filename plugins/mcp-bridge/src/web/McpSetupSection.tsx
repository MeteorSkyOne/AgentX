import { Button, Card, copyTextToClipboard } from "@agentx/web-core/ui";
import { Check, Copy, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { McpSetupCommands } from "../schema.ts";

export interface McpSetupSectionProps {
  setup: McpSetupCommands;
  copyResetDelayMs?: number;
}

type SetupTab = "all" | "claude" | "codex" | "cursor" | "generic";

function buildCursorConfig(command: string): string {
  const parts = command.trim().split(/\s+/);
  const bin = parts[0] ?? "agentx";
  const args = parts.slice(1);
  return JSON.stringify(
    {
      mcpServers: {
        agentx: {
          command: bin,
          args,
        },
      },
    },
    null,
    2,
  );
}

export function McpSetupSection({ setup, copyResetDelayMs = 1_500 }: McpSetupSectionProps) {
  const [activeTab, setActiveTab] = useState<SetupTab>("all");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const cursorSnippet = buildCursorConfig(setup.command);

  const entries = [
    { key: "stdio", group: "generic", label: "Stdio Bridge", code: setup.command },
    { key: "claude", group: "claude", label: "Claude Code", code: setup.claudeCommand },
    { key: "codex", group: "codex", label: "Codex CLI", code: setup.codexCommand },
    { key: "cursor", group: "cursor", label: "Cursor (.cursor/mcp.json)", code: cursorSnippet },
    { key: "pi", group: "generic", label: "Pi Agent", code: setup.piCommand },
    { key: "agy", group: "generic", label: "Antigravity CLI", code: setup.agyCommand },
  ] as const;

  const visibleEntries =
    activeTab === "all" ? entries : entries.filter((item) => item.group === activeTab);

  const handleCopy = async (key: string, text: string) => {
    try {
      await copyTextToClipboard(text);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, copyResetDelayMs);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-start gap-2">
          <Terminal className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <div>
            <h3 className="font-display text-sm font-bold text-foreground">
              CLI MCP Connection Commands
            </h3>
            <p className="text-xs text-muted-foreground">
              Connect external coding agents directly to this project via stdio JSON-RPC 2.0.
            </p>
          </div>
        </div>

        <div className="inline-flex flex-wrap rounded-xl border-2 border-border bg-muted/50 p-0.5">
          {(
            [
              ["all", "All"],
              ["claude", "Claude"],
              ["codex", "Codex"],
              ["cursor", "Cursor"],
              ["generic", "Generic"],
            ] as const
          ).map(([id, label]) => (
            <Button
              key={id}
              type="button"
              variant={activeTab === id ? "secondary" : "ghost"}
              size="sm"
              className="h-7 rounded-lg px-2.5 text-xs"
              onClick={() => setActiveTab(id)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      <div className="grid gap-2">
        {visibleEntries.map((item) => (
          <div
            key={item.key}
            className="flex items-start justify-between gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-semibold text-muted-foreground">{item.label}</div>
              <pre
                data-testid={`mcp-setup-${item.key}`}
                className="mt-0.5 overflow-x-auto font-mono text-xs break-all whitespace-pre-wrap text-foreground"
              >
                {item.code}
              </pre>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Copy ${item.label}`}
              onClick={() => void handleCopy(item.key, item.code)}
              className="shrink-0"
            >
              {copiedKey === item.key ? (
                <Check className="h-3.5 w-3.5 text-primary" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copiedKey === item.key ? "Copied" : "Copy"}
            </Button>
          </div>
        ))}
      </div>
    </Card>
  );
}
