import { createContext } from "react";

export type MentionLabels = Record<string, string>;

export const MentionLabelsContext = createContext<MentionLabels | undefined>(undefined);
export const messageBodyClassName =
  "prose prose-sm min-w-0 w-full max-w-full overflow-x-auto break-words select-text dark:prose-invert";

const MENTION_TEXT_RE = /@([A-Za-z0-9][A-Za-z0-9_-]*)/g;

export function buildMentionLabels(
  agents: ReadonlyArray<{ handle: string; name: string }>,
): MentionLabels {
  const labels: MentionLabels = {};
  for (const agent of agents) {
    if (agent.handle && agent.name) {
      labels[agent.handle.toLowerCase()] = agent.name;
    }
  }
  return labels;
}

export function displayMentionLabels(text: string, mentionLabels?: MentionLabels): string {
  if (!mentionLabels) return text;
  return text.replace(MENTION_TEXT_RE, (match, handle: string) => {
    const label = mentionLabels[handle.toLowerCase()]?.trim();
    return label ? `@${label}` : match;
  });
}
