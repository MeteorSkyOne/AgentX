import type { Message } from "@agentx/protocol";

export function getSystemCommandName(message: Message): string | null {
  if (message.senderType !== "system") return null;
  const meta = message.metadata;
  if (meta?.command !== true) return null;
  const raw =
    typeof meta.commandName === "string"
      ? meta.commandName
      : typeof meta.command_name === "string"
        ? meta.command_name
        : null;
  const normalized = raw?.trim().toLowerCase() ?? "";
  return normalized || null;
}

export function isSystemCommandMessage(message: Message): boolean {
  return message.senderType === "system" && message.metadata?.command === true;
}

export function isContextSeparatorMessage(message: Message): boolean {
  const cmdName = getSystemCommandName(message);
  return (cmdName === "new" || cmdName === "clear") && message.metadata?.separator === true;
}
