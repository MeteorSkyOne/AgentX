import type { SystemPromptMode } from "@agentx/protocol";
import { Label } from "../../ui/label.tsx";
import { Select } from "../../ui/select.tsx";
import { Textarea } from "../../ui/textarea.tsx";
import { SYSTEM_PROMPT_MODE_OPTIONS, systemPromptPlaceholder } from "./agentUtils.ts";

export interface AgentPromptSectionProps {
  systemPrompt: string;
  systemPromptMode: SystemPromptMode;
  onSystemPromptChange: (value: string) => void;
  onSystemPromptModeChange: (mode: SystemPromptMode) => void;
}

export function AgentPromptSection({
  systemPrompt,
  systemPromptMode,
  onSystemPromptChange,
  onSystemPromptModeChange,
}: AgentPromptSectionProps) {
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="agent-system-prompt" className="text-xs">
          System prompt
        </Label>
        <Select
          aria-label="Agent system prompt mode"
          value={systemPromptMode}
          onChange={(e) =>
            onSystemPromptModeChange(e.target.value === "replace" ? "replace" : "append")
          }
          className="w-28"
          selectClassName="h-8 text-xs"
        >
          {SYSTEM_PROMPT_MODE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Select>
      </div>
      <Textarea
        id="agent-system-prompt"
        aria-label="Agent system prompt"
        rows={4}
        value={systemPrompt}
        onChange={(e) => onSystemPromptChange(e.target.value)}
        placeholder={systemPromptPlaceholder(systemPromptMode)}
      />
    </div>
  );
}
