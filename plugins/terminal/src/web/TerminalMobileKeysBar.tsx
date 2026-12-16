import { Button } from "@agentx/web-core/ui";

export interface TerminalMobileKeysBarProps {
  disabled: boolean;
  onSendInput: (data: string) => void;
}

const MOBILE_TERMINAL_KEYS = [
  { label: "Esc", ariaLabel: "Send Escape", data: "\x1b" },
  { label: "Tab", ariaLabel: "Send Tab", data: "\t" },
  { label: "Ctrl+C", ariaLabel: "Send Ctrl+C", data: "\x03" },
  { label: "Ctrl+D", ariaLabel: "Send Ctrl+D", data: "\x04" },
  { label: "Ctrl+L", ariaLabel: "Send Ctrl+L", data: "\x0c" },
  { label: "↑", ariaLabel: "Send Up Arrow", data: "\x1b[A" },
  { label: "↓", ariaLabel: "Send Down Arrow", data: "\x1b[B" },
  { label: "←", ariaLabel: "Send Left Arrow", data: "\x1b[D" },
  { label: "→", ariaLabel: "Send Right Arrow", data: "\x1b[C" },
] as const;

export function TerminalMobileKeysBar({ disabled, onSendInput }: TerminalMobileKeysBarProps) {
  return (
    <div
      data-testid="terminal-mobile-keys"
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border bg-sidebar px-2 pt-1.5 pb-[calc(0.375rem+env(safe-area-inset-bottom))] md:hidden"
    >
      {MOBILE_TERMINAL_KEYS.map((item) => (
        <Button
          key={item.label}
          type="button"
          size="sm"
          variant="outline"
          className="h-8 shrink-0 px-2.5 font-mono text-xs"
          aria-label={item.ariaLabel}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onSendInput(item.data)}
        >
          {item.label}
        </Button>
      ))}
    </div>
  );
}
