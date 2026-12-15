import type { RuntimeAttachment, RuntimeInput } from "@agentx/protocol";

export function formatRuntimeAttachmentReferences(
  prompt: string,
  attachments: readonly RuntimeAttachment[],
): string {
  if (attachments.length === 0) {
    return prompt;
  }
  const basePrompt = prompt.trim() === "" ? "Please review the attached file(s)." : prompt;
  const lines = [basePrompt, "", "Attachments available to this agent:"];
  for (const attachment of attachments) {
    const label = attachment.filename || attachment.id;
    const meta: string[] = [];
    if (attachment.kind) {
      meta.push(attachment.kind);
    }
    if (attachment.contentType) {
      meta.push(attachment.contentType);
    }
    if (attachment.sizeBytes > 0) {
      meta.push(`${attachment.sizeBytes} bytes`);
    }
    const metaSuffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
    const pathSuffix = attachment.localPath ? `: ${attachment.localPath}` : "";
    lines.push(`- ${label}${metaSuffix}${pathSuffix}`);
  }
  return lines.join("\n");
}

/**
 * Renders a runtime prompt with optional context and attachment file references,
 * matching v1 `Input.RenderedPrompt()`.
 */
export function renderRuntimePromptWithAttachments(input: RuntimeInput): string {
  const prompt = formatRuntimeAttachmentReferences(input.prompt, input.attachments ?? []);
  if (!input.context) {
    return prompt;
  }
  return `${input.context}\n\nCurrent user message:\n${prompt}`;
}
