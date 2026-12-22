import { expect, test } from "bun:test";
import { applyPiEvent, createPiTurnState } from "../src/events.ts";

test("Pi keeps public commentary separate from reasoning, tool output and retry notes", () => {
  const s = createPiTurnState();
  const delta = (type: string, delta: string) =>
    applyPiEvent({ type: "message_update", assistantMessageEvent: { type, delta } }, s);
  const end = (text: string) =>
    applyPiEvent(
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
      s,
    );
  delta("thinking_delta", "hidden");
  delta("text_delta", "Check");
  expect(end("Checking").events).toEqual([
    { type: "delta", text: "", thinking: "hidden" },
    { type: "delta", text: "Checking", clearText: true },
  ]);
  const tools = applyPiEvent(
    { type: "tool_execution_start", toolName: "read", toolCallId: "tool" },
    s,
  ).events;
  expect(tools[0]).toMatchObject({
    clearText: true,
    process: [{ type: "commentary", text: "Checking" }],
  });
  expect(tools[1]).toMatchObject({ process: [{ type: "tool_call" }] });
  expect(end("Only full text").events[0]).toMatchObject({ text: "Only full text" });
  const nested = applyPiEvent(
    {
      type: "tool_execution_start",
      toolName: "read",
      parentToolCallId: "sub",
      toolCallId: "other",
    },
    s,
  );
  expect(nested.events).toHaveLength(1);
  expect(s.text).toBe("Only full text");
  expect(
    applyPiEvent({ type: "message_start", message: { role: "assistant" } }, s).events[0],
  ).toMatchObject({ clearText: true, process: [{ type: "commentary", text: "Only full text" }] });
  for (const rec of [
    { type: "compaction_start", reason: "auto" },
    { type: "compaction_end", result: { tokensBefore: 120, tokensAfter: 60 } },
    { type: "compaction_end", aborted: true },
    { type: "compaction_end", errorMessage: "retry" },
    { type: "extension_error", error: "invalid" },
    {
      type: "message_end",
      message: {
        role: "custom",
        display: true,
        customType: "note",
        content: [{ type: "text", text: "note" }],
      },
    },
  ])
    expect(applyPiEvent(rec, s).events[0]).toMatchObject({ process: [{ type: "thinking" }] });
  delta("text_delta", "an");
  delta("text_delta", "swer");
  expect(s.text).toBe("answer");
  applyPiEvent({ type: "auto_retry_end", success: false, finalError: "no output" }, s);
  expect(s.lastError).toBe("no output");
});
