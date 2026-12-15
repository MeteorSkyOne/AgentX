export function formatHttpErrorMessage(status: number, rawBody: string, fallback?: string): string {
  const trimmed = rawBody.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.error === "string" && record.error.trim() !== "") {
          return record.error.trim();
        }
        if (typeof record.message === "string" && record.message.trim() !== "") {
          return record.message.trim();
        }
      }
    } catch {
      // Fall back to status + raw text when body is not valid JSON.
    }
  }
  const detail = trimmed || fallback || "Request failed";
  return `HTTP ${status}: ${detail}`;
}
