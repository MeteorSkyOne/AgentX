import type { Agent, ConversationSkill, ConversationType } from "@agentx/protocol";
import { skipToken, useQuery } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  buildSlashCommandOptions,
  commandLookupKey,
  mentionDisplayName,
  mentionTokenAt,
  type SlashCommandDefinition,
  skillTokenAt,
  slashCommandIndicator,
  slashCommandIndicatorForName,
  slashCommandTokenAt,
} from "./composerParsing.ts";

export function useComposerAutocomplete({
  body,
  caret,
  conversation,
  mentionAgents,
  fetchSkills,
  setBody,
  setCaret,
  textareaRef,
}: {
  body: string;
  caret: number;
  conversation?: { type: ConversationType; id: string };
  mentionAgents: Array<Pick<Agent, "id" | "name" | "handle" | "kind">>;
  fetchSkills?: (type: ConversationType, id: string) => Promise<ConversationSkill[]>;
  setBody: (value: string) => void;
  setCaret: (caret: number) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [commandIndex, setCommandIndex] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [dismissedCommandKey, setDismissedCommandKey] = useState<string | null>(null);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);

  const trimmed = body.trim();
  const slashToken = useMemo(() => slashCommandTokenAt(body, caret), [body, caret]);
  const dollarToken = useMemo(() => skillTokenAt(body, caret), [body, caret]);
  const commandToken = slashToken ?? dollarToken;

  const shouldFetchSkills = Boolean(
    conversation && fetchSkills && (commandToken || trimmed.startsWith("/")),
  );
  const skillsQuery = useQuery({
    queryKey: ["conversation-skills", conversation?.type, conversation?.id],
    queryFn:
      shouldFetchSkills && conversation && fetchSkills
        ? () => fetchSkills(conversation.type, conversation.id)
        : skipToken,
    staleTime: 15_000,
  });

  const allSlashCommands = useMemo(
    () => buildSlashCommandOptions(skillsQuery.data ?? [], mentionAgents.length > 1),
    [skillsQuery.data, mentionAgents.length],
  );

  const commandIndicator = useMemo(
    () =>
      slashToken
        ? slashCommandIndicatorForName(slashToken.query, allSlashCommands)
        : slashCommandIndicator(trimmed, allSlashCommands),
    [allSlashCommands, slashToken, trimmed],
  );

  const commandKey = commandToken
    ? `${commandToken.start}:${commandToken.end}:${commandToken.query}`
    : null;
  const commandMatches = useMemo(() => {
    if (!commandToken) return [];
    const query = commandLookupKey(commandToken.query);
    return allSlashCommands.filter(
      (cmd) =>
        (!dollarToken || cmd.kind === "skill") && commandLookupKey(cmd.name).startsWith(query),
    );
  }, [allSlashCommands, commandToken, dollarToken]);
  const commandOpen = Boolean(
    commandToken && commandMatches.length > 0 && commandKey !== dismissedCommandKey,
  );

  const mentionToken = useMemo(() => mentionTokenAt(body, caret), [body, caret]);
  const mentionKey = mentionToken
    ? `${mentionToken.start}:${mentionToken.end}:${mentionToken.query}`
    : null;
  const mentionMatches = useMemo(() => {
    if (!mentionToken) return [];
    const query = mentionToken.query.toLowerCase();
    return mentionAgents.filter(
      (agent) =>
        agent.handle.toLowerCase().includes(query) || agent.name.toLowerCase().includes(query),
    );
  }, [mentionAgents, mentionToken]);
  const mentionOpen = Boolean(
    mentionToken && mentionMatches.length > 0 && mentionKey !== dismissedMentionKey,
  );

  useEffect(() => {
    void mentionKey;
    setMentionIndex(0);
  }, [mentionKey]);

  useEffect(() => {
    void commandKey;
    setCommandIndex(0);
  }, [commandKey]);

  useEffect(() => {
    if (!commandToken) setDismissedCommandKey(null);
  }, [commandToken]);

  useEffect(() => {
    if (!mentionToken) setDismissedMentionKey(null);
  }, [mentionToken]);

  // Restore once after React writes the new value, before another keystroke can arrive.
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const pos = pendingCaret.current;
    if (pos === null) return;
    pendingCaret.current = null;
    textareaRef.current?.focus();
    textareaRef.current?.setSelectionRange(pos, pos);
  });

  function applyCompletion(next: string, pos: number) {
    pendingCaret.current = pos;
    setBody(next);
    setCaret(pos);
  }

  function insertMention(agent: Pick<Agent, "name" | "handle">) {
    if (!mentionToken) return;
    const label = mentionDisplayName(agent);
    const next = `${body.slice(0, mentionToken.start)}@${label} ${body.slice(mentionToken.end)}`;
    applyCompletion(next, mentionToken.start + label.length + 2);
    setDismissedMentionKey(null);
  }

  function insertCommand(command: SlashCommandDefinition) {
    if (!commandToken) return;
    const args = [body.slice(0, commandToken.start).trim(), body.slice(commandToken.end).trim()]
      .filter(Boolean)
      .join(" ");
    const prefix =
      command.kind === "skill" && command.agentHandle && mentionAgents.length > 1
        ? `/${command.name} @${command.agentName?.trim() || command.agentHandle}`
        : `/${command.name}`;
    const next = args ? `${prefix} ${args}` : `${prefix} `;
    applyCompletion(next, next.length);
    setDismissedCommandKey(null);
  }

  function handleAutocompleteKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (commandOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setCommandIndex((i) => (i + 1) % commandMatches.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setCommandIndex((i) => (i - 1 + commandMatches.length) % commandMatches.length);
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const chosen = commandMatches[commandIndex];
        if (chosen) {
          event.preventDefault();
          insertCommand(chosen);
        }
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedCommandKey(commandKey);
        return true;
      }
    }
    if (mentionOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionMatches.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const chosen = mentionMatches[mentionIndex];
        if (chosen) {
          event.preventDefault();
          insertMention(chosen);
        }
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedMentionKey(mentionKey);
        return true;
      }
    }
    return false;
  }

  function resetAutocomplete() {
    setCommandIndex(0);
    setMentionIndex(0);
    setDismissedCommandKey(null);
    setDismissedMentionKey(null);
  }

  return {
    commandIndicator,
    commandOpen,
    commandMatches,
    commandIndex,
    mentionOpen,
    mentionMatches,
    mentionIndex,
    insertCommand,
    insertMention,
    handleAutocompleteKeyDown,
    resetAutocomplete,
  };
}
