import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Agent, ConversationSkill, Message } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "ag_1",
    orgId: "org_1",
    kind: "claude",
    name: "Claude Assistant",
    handle: "claude",
    description: "",
    systemPrompt: "",
    systemPromptMode: "append",
    model: "",
    effort: "",
    configWorkspaceId: "ws_1",
    defaultWorkspaceId: null,
    flags: { enabled: true, fastMode: false, yoloMode: false },
    env: {},
    mcpConfig: { disabledTools: [], disabledPlugins: [] },
    runtimeConfig: {},
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

// Happy DOM has no layout. Observe which item the menu brings into view on each key.
function trackSelection(menu: HTMLElement) {
  const selected: number[] = [];
  const items = menu.querySelectorAll("button");
  expect(items.length).toBeGreaterThan(1);
  items.forEach((item, index) => {
    item.scrollIntoView = () => {
      selected.push(index);
    };
  });
  return selected;
}

describe("Composer, IME Guard, Autocomplete & Slots", () => {
  const queryClients: QueryClient[] = [];

  function makeQueryClient() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    queryClients.push(qc);
    return qc;
  }

  afterEach(async () => {
    while (queryClients.length > 0) {
      queryClients.pop()?.clear();
    }
    await new Promise((r) => setTimeout(r, 25));
  });

  beforeEach(async () => {
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    useSlotStore.getState().clear();
  });

  test("mentionDisplayNamesToHandles and token parsers handle @mentions, /commands, and $skills", async () => {
    const { mentionDisplayNamesToHandles, mentionTokenAt, slashCommandTokenAt, skillTokenAt } =
      await import("../src/components/chat/composerParsing.ts");

    const agents = [
      { name: "Claude Assistant", handle: "claude" },
      { name: "Codex", handle: "codex" },
    ];
    expect(mentionDisplayNamesToHandles("Hey @Claude Assistant please ask @Codex", agents)).toBe(
      "Hey @claude please ask @codex",
    );

    expect(mentionTokenAt("hello @cla", 10)).toEqual({ start: 6, end: 10, query: "cla" });
    expect(mentionTokenAt("email@domain.com", 10)).toBeNull();
    expect(mentionTokenAt("hello ", 6)).toBeNull();
    expect(slashCommandTokenAt("/rev", 4)).toEqual({ start: 0, end: 4, query: "rev" });
    expect(slashCommandTokenAt("foo/bar", 7)).toBeNull();
    expect(slashCommandTokenAt("/rev\nline2", 10)).toBeNull();
    expect(skillTokenAt("run $my-sk", 10)).toEqual({ start: 4, end: 10, query: "my-sk" });
    expect(skillTokenAt("cost $10 foo", 12)).toBeNull();

    const { buildSlashCommandOptions, slashCommandIndicator } = await import(
      "../src/components/chat/composerParsing.ts"
    );
    const cmds = buildSlashCommandOptions(
      [{ name: "deploy", description: "", source: "skill", agentId: "a1", agentHandle: "bot" }],
      true,
    );
    expect(cmds.some((c) => c.description.includes("@bot"))).toBe(true);
    expect(slashCommandIndicator("/", cmds)?.status).toBe("pending");
    expect(slashCommandIndicator("/dep", cmds)?.status).toBe("pending");
    expect(slashCommandIndicator("/deploy", cmds)?.status).toBe("recognized");
    expect(slashCommandIndicator("/nope", cmds)?.status).toBe("unknown");
  });

  test("guards Enter during IME composition, keyCode 229, and <40ms WebKit grace window", async () => {
    const { Composer } = await import("../src/components/chat/Composer.tsx");
    const sentBodies: string[] = [];
    const qc = makeQueryClient();

    const { getByPlaceholderText } = rtl.render(
      <QueryClientProvider client={qc}>
        <Composer
          conversation={{ type: "channel", id: "ch_1", label: "#general" }}
          mentionAgents={[makeAgent()]}
          onSend={async (body) => {
            sentBodies.push(body);
            return {
              id: "m_1",
              orgId: "org_1",
              conversationType: "channel",
              conversationId: "ch_1",
              senderType: "user",
              senderId: "u_1",
              kind: "text",
              body,
              metadata: {},
              replyToId: null,
              attachments: [],
              createdAt: 1000,
              updatedAt: 1000,
            };
          }}
        />
      </QueryClientProvider>,
    );

    const textarea = getByPlaceholderText(/Message/) as HTMLTextAreaElement;
    rtl.fireEvent.change(textarea, { target: { value: "你好", selectionStart: 2 } });

    const clock = spyOn(performance, "now").mockReturnValue(1000);
    try {
      // During composition and the 39 ms grace interval, Enter stays with the IME.
      rtl.fireEvent.compositionStart(textarea);
      expect(rtl.fireEvent.keyDown(textarea, { key: "Enter" })).toBe(true);
      rtl.fireEvent.compositionEnd(textarea);
      clock.mockReturnValue(1039);
      expect(rtl.fireEvent.keyDown(textarea, { key: "Enter" })).toBe(true);
      clock.mockReturnValue(1040);
      expect(rtl.fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229, which: 229 })).toBe(
        true,
      );
      expect(sentBodies).toEqual([]);
      expect(rtl.fireEvent.keyDown(textarea, { key: "Enter" })).toBe(false);
    } finally {
      clock.mockRestore();
    }
    await rtl.waitFor(() => {
      expect(sentBodies).toEqual(["你好"]);
    });
  });

  test("autocompletes @mentions (converting display name to handle on send), /commands, and $skills, and renders slots", async () => {
    const { Composer } = await import("../src/components/chat/Composer.tsx");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");

    useSlotStore.getState().register("composer.banners", {
      id: "banner-1",
      pluginId: "p1",
      label: "Banner",
      component: () => <div data-testid="slot-banner">Quota OK</div>,
    });
    useSlotStore.getState().register("composer.actions", {
      id: "act-1",
      pluginId: "p1",
      label: "ExtraAction",
      component: () => <button type="button">Extra</button>,
    });

    const skills: ConversationSkill[] = [
      {
        name: "deploy-prod",
        description: "Deploy safely",
        source: "skill",
        agentId: "ag_1",
        agentHandle: "claude",
        agentName: "Claude Assistant",
      },
    ];
    skills.push({
      name: "report",
      description: "Show report",
      source: "skill",
      agentId: "ag_1",
      agentHandle: "claude",
      agentName: "Claude Assistant",
    });
    const sent: string[] = [];
    const qc = makeQueryClient();

    const { getByPlaceholderText, getByText, getByTestId, getByRole } = rtl.render(
      <QueryClientProvider client={qc}>
        <Composer
          conversation={{ type: "channel", id: "ch_1", label: "#general" }}
          mentionAgents={[makeAgent(), makeAgent({ id: "ag_2", name: "Beta Bot", handle: "beta" })]}
          fetchSkills={async () => skills}
          replyToMessage={
            {
              id: "m_orig",
              senderType: "user",
              senderId: "u_1",
              body: "Original text",
            } as Message
          }
          onCancelReplyTo={() => {}}
          onSend={async (body) => {
            sent.push(body);
            return {
              id: "m_2",
              orgId: "org_1",
              conversationType: "channel",
              conversationId: "ch_1",
              senderType: "user",
              senderId: "u_1",
              kind: "text",
              body,
              metadata: {},
              replyToId: null,
              attachments: [],
              createdAt: 1000,
              updatedAt: 1000,
            };
          }}
        />
      </QueryClientProvider>,
    );

    expect(getByTestId("slot-banner")).toBeTruthy();
    expect(getByRole("button", { name: "Extra" })).toBeTruthy();
    expect(getByText(/Replying to/)).toBeTruthy();

    const textarea = getByPlaceholderText(/Message/) as HTMLTextAreaElement;

    // Trigger $ skill autocomplete + ArrowDown/ArrowUp/Escape
    rtl.fireEvent.change(textarea, { target: { value: "$", selectionStart: 1 } });
    await rtl.waitFor(() => {
      expect(getByText("Deploy safely")).toBeTruthy();
    });
    const commandMoves = trackSelection(getByTestId("composer-command-menu"));
    rtl.fireEvent.keyDown(textarea, { key: "ArrowDown" });
    rtl.fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(commandMoves).toEqual([1, 0]);
    rtl.fireEvent.keyDown(textarea, { key: "Escape" });
    expect(rtl.within(document.body).queryByTestId("composer-command-menu")).toBeNull();
    rtl.fireEvent.change(textarea, { target: { value: "$dep", selectionStart: 4 } });
    await rtl.waitFor(() => {
      expect(getByText("Deploy safely")).toBeTruthy();
    });
    rtl.fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toContain("/deploy-prod");

    // Trigger @ mention autocomplete + ArrowDown/ArrowUp/Escape + Tab
    rtl.fireEvent.change(textarea, { target: { value: "Ask @", selectionStart: 5 } });
    await rtl.waitFor(() => {
      expect(getByText("Claude Assistant")).toBeTruthy();
    });
    const mentionMoves = trackSelection(getByTestId("composer-mention-menu"));
    rtl.fireEvent.keyDown(textarea, { key: "ArrowDown" });
    rtl.fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(mentionMoves).toEqual([1, 0]);
    rtl.fireEvent.keyDown(textarea, { key: "Escape" });
    expect(rtl.within(document.body).queryByTestId("composer-mention-menu")).toBeNull();
    rtl.fireEvent.change(textarea, { target: { value: "Ask @Cl", selectionStart: 7 } });
    await rtl.waitFor(() => {
      expect(getByText("Claude Assistant")).toBeTruthy();
    });
    rtl.fireEvent.keyDown(textarea, { key: "Tab" });
    expect(textarea.value).toBe("Ask @Claude Assistant ");

    // Open the native picker, select a file, then remove it before sending.
    const attachBtn = getByRole("button", { name: "Attach files" });
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("Missing attachment picker");
    let pickerOpened = false;
    fileInput.addEventListener(
      "click",
      () => {
        pickerOpened = true;
      },
      { once: true },
    );
    rtl.fireEvent.click(attachBtn);
    expect(pickerOpened).toBe(true);
    const pickedFile = new File(["hello"], "picked.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [pickedFile], configurable: true });
    rtl.fireEvent.change(fileInput);
    expect(getByText("picked.txt")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Remove attachment" }));
    expect(rtl.within(document.body).queryByText("picked.txt")).toBeNull();

    // Send converts @Claude Assistant -> @claude
    rtl.fireEvent.click(getByRole("button", { name: "Send" }));
    await rtl.waitFor(() => {
      expect(sent).toEqual(["Ask @claude"]);
    });
  });

  test("handles queue Steer/Remove and pasted file attachment with upload progress bar", async () => {
    const { Composer } = await import("../src/components/chat/Composer.tsx");
    const qc = makeQueryClient();
    const steered: string[] = [];
    const deleted: string[] = [];

    const { getByPlaceholderText, getAllByRole, getByRole, getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <Composer
          conversation={{ type: "channel", id: "ch_1", label: "#general" }}
          mentionAgents={[makeAgent()]}
          queuedPrompts={[
            {
              queueId: "q_1",
              messageId: "m_q1",
              agentId: "ag_1",
              body: "Queued instruction",
              canSteer: true,
              createdAt: 1000,
            },
            {
              queueId: "q_2",
              messageId: "m_q2",
              agentId: "ag_1",
              body: "Second queued",
              canSteer: false,
              createdAt: 1001,
            },
          ]}
          onSteerQueuedPrompt={async (id) => {
            steered.push(id);
            throw new Error("Steer failed");
          }}
          onDeleteQueuedPrompt={async (id) => {
            deleted.push(id);
          }}
          onSend={async (_body, opts) => {
            opts?.onUploadProgress?.({ loaded: 50, total: 100, percent: 50 });
            return {
              id: "m_3",
              orgId: "org_1",
              conversationType: "channel",
              conversationId: "ch_1",
              senderType: "user",
              senderId: "u_1",
              kind: "text",
              body: "",
              metadata: {},
              replyToId: null,
              attachments: [],
              createdAt: 1000,
              updatedAt: 1000,
            };
          }}
        />
      </QueryClientProvider>,
    );

    expect(getByText("Queued instruction")).toBeTruthy();
    const steerBtn = getAllByRole("button", { name: "Steer into current turn" })[0];
    const removeBtn = getAllByRole("button", { name: "Remove from queue" })[1];
    if (!steerBtn || !removeBtn) throw new Error("Expected queue action buttons");
    rtl.fireEvent.click(steerBtn);
    rtl.fireEvent.click(removeBtn);
    await rtl.waitFor(() => {
      expect(steered).toEqual(["q_1"]);
      expect(deleted).toEqual(["q_2"]);
    });

    const textarea = getByPlaceholderText(/Message/);
    const file = new File(["abc"], "snippet.txt", { type: "text/plain" });
    rtl.fireEvent.paste(textarea, {
      clipboardData: { files: [file] },
    });

    await rtl.waitFor(() => {
      expect(getByText("snippet.txt")).toBeTruthy();
    });

    rtl.fireEvent.click(getByRole("button", { name: "Remove attachment" }));
    expect(rtl.within(document.body).queryByText("snippet.txt")).toBeNull();
    const { UploadProgressBar } = await import(
      "../src/components/chat/ComposerAutocompleteMenu.tsx"
    );
    const { emitWebAction } = await import("../src/stores/webEventHub.ts");

    rtl.act(() => {
      emitWebAction("composer:insertText", { text: "Inserted snippet", focus: true });
    });
    expect((textarea as HTMLTextAreaElement).value).toBe("Inserted snippet");

    // Drag and drop 6 files -> 5 accepted, 1 rejected
    const sixFiles = Array.from(
      { length: 6 },
      (_, i) => new File([`data-${i}`], `f-${i}.txt`, { type: "text/plain" }),
    );
    const resting = textarea.parentElement?.className;
    rtl.fireEvent.dragOver(textarea, { dataTransfer: { types: ["Files"], files: sixFiles } });
    expect(textarea.parentElement?.className).not.toBe(resting);
    rtl.fireEvent.dragLeave(textarea, { relatedTarget: null });
    expect(textarea.parentElement?.className).toBe(resting);
    rtl.fireEvent.drop(textarea, { dataTransfer: { types: ["Files"], files: sixFiles } });
    await rtl.waitFor(() => {
      expect(getByText("f-0.txt")).toBeTruthy();
      expect(getByText(/exceeds the 5 file limit/)).toBeTruthy();
    });

    const { getByText: getBarText } = rtl.render(
      <>
        <UploadProgressBar progress={{ loaded: 512, total: 1024, percent: 50 }} />
        <UploadProgressBar progress={{ loaded: 1024, total: 1024, percent: 100 }} />
        <UploadProgressBar progress={{ loaded: 100, total: 0, percent: 0 }} />
      </>,
    );
    expect(getBarText("50%")).toBeTruthy();
    expect(getBarText("Processing upload…")).toBeTruthy();
    expect(getBarText("Uploading…")).toBeTruthy();
  });

  test("handles error rollback on failed send, typing banner, mouseDown autocomplete, and cancel reply", async () => {
    const { Composer } = await import("../src/components/chat/Composer.tsx");
    const qc = makeQueryClient();
    let canceled = 0;
    let failSend = true;
    const {
      getByPlaceholderText: getErrPlaceholder,
      getByRole: getErrRole,
      getByText: getErrText,
      getByTestId: getErrTestId,
    } = rtl.render(
      <QueryClientProvider client={qc}>
        <Composer
          conversation={{ type: "channel", id: "ch_err", label: "#err" }}
          mentionAgents={[makeAgent(), makeAgent({ id: "ag_2", name: "Codex", handle: "codex" })]}
          typingAgents={[{ name: "Claude" }, { name: "Codex" }]}
          fetchSkills={async () => [
            {
              name: "deploy-s",
              description: "Deploy",
              source: "skill",
              agentId: "ag_1",
              agentHandle: "claude",
            },
          ]}
          replyToMessage={{
            id: "m_r",
            orgId: "org_1",
            conversationType: "channel",
            conversationId: "ch_err",
            senderType: "system",
            senderId: "sys",
            kind: "text",
            body: "Parent",
            metadata: {},
            replyToId: null,
            attachments: [],
            createdAt: 1,
            updatedAt: 1,
          }}
          onCancelReplyTo={() => {
            canceled += 1;
          }}
          onSend={async () => {
            if (failSend) throw new Error("Send rejected");
            return {
              id: "m_ok",
              orgId: "org_1",
              conversationType: "channel",
              conversationId: "ch_err",
              senderType: "user",
              senderId: "u1",
              kind: "text",
              body: "Draft keep",
              metadata: {},
              replyToId: null,
              attachments: [],
              createdAt: 1,
              updatedAt: 1,
            };
          }}
        />
      </QueryClientProvider>,
    );
    expect(getErrText("Claude, Codex are typing")).toBeTruthy();
    rtl.fireEvent.click(getErrRole("button", { name: "Cancel reply" }));
    expect(canceled).toBe(1);
    const { ComposerQueueAndTypingBar, ComposerReplyBanner } = await import(
      "../src/components/chat/ComposerQueueBar.tsx"
    );
    const { unmount: unmountSingle } = rtl.render(
      <>
        <ComposerQueueAndTypingBar
          typingAgents={[{ name: "Claude" }]}
          queuedPrompts={[]}
          mentionAgents={[]}
          steeringQueueIDs={new Set()}
          deletingQueueIDs={new Set()}
        />
        <ComposerReplyBanner
          replyToMessage={{
            id: "m_ag",
            orgId: "org_1",
            conversationType: "channel",
            conversationId: "ch_err",
            senderType: "agent",
            senderId: "ag_1",
            kind: "text",
            body: "",
            metadata: {},
            replyToId: null,
            attachments: [],
            createdAt: 1,
            updatedAt: 1,
          }}
          mentionAgents={[makeAgent()]}
        />
      </>,
    );
    expect(getErrText("Claude is typing")).toBeTruthy();
    expect(getErrText("Replying to Claude Assistant")).toBeTruthy();
    unmountSingle();
    const errArea = getErrPlaceholder(/Message/) as HTMLTextAreaElement;
    rtl.fireEvent.change(errArea, { target: { value: "@Cl", selectionStart: 3 } });
    await rtl.waitFor(() => expect(getErrText("Claude Assistant")).toBeTruthy());
    errArea.setSelectionRange(0, 0);
    rtl.fireEvent.click(errArea);
    expect(rtl.within(document.body).queryByTestId("composer-mention-menu")).toBeNull();
    errArea.setSelectionRange(3, 3);
    rtl.fireEvent.keyUp(errArea, { key: "End" });
    rtl.fireEvent.mouseDown(getErrText("Claude Assistant"));
    expect(errArea.value).toBe("@Claude Assistant ");
    rtl.fireEvent.change(errArea, { target: { value: "$de", selectionStart: 3 } });
    await rtl.waitFor(() => expect(getErrTestId("composer-command-menu")).toBeTruthy());
    const cmdBtn = getErrTestId("composer-command-menu").querySelector("button");
    if (!cmdBtn) throw new Error("Missing command option");
    rtl.fireEvent.mouseDown(cmdBtn);
    expect(errArea.value).toBe("/deploy-s @claude ");
    rtl.fireEvent.change(errArea, { target: { value: "Draft keep", selectionStart: 10 } });
    rtl.fireEvent.click(getErrRole("button", { name: "Send" }));
    await rtl.waitFor(() => {
      expect(getErrText("Send rejected")).toBeTruthy();
      expect(errArea.value).toBe("Draft keep");
    });
    failSend = false;
    rtl.fireEvent.click(getErrRole("button", { name: "Send" }));
    await rtl.waitFor(() => expect(errArea.value).toBe(""));
  });

  test("resets autocomplete index on narrowing, grows multiline height, and isolates per-conversation drafts & attachments", async () => {
    const { Composer } = await import("../src/components/chat/Composer.tsx");
    const { useChatStore } = await import("../src/stores/chatStore.ts");
    useChatStore.getState().reset();
    const qc = makeQueryClient();

    const agents = [
      makeAgent({ id: "ag_1", name: "Alpha Bot", handle: "alpha" }),
      makeAgent({ id: "ag_2", name: "Beta Bot", handle: "beta" }),
    ];

    const { getByPlaceholderText, getByText, queryByText, rerender } = rtl.render(
      <QueryClientProvider client={qc}>
        <Composer
          conversation={{ type: "channel", id: "ch_a", label: "#a" }}
          draftKey="u1:channel:ch_a"
          mentionAgents={agents}
          onSend={async (body) => ({
            id: "m_1",
            orgId: "org_1",
            conversationType: "channel",
            conversationId: "ch_a",
            senderType: "user",
            senderId: "u1",
            kind: "text",
            body,
            metadata: {},
            replyToId: null,
            attachments: [],
            createdAt: 1,
            updatedAt: 1,
          })}
        />
      </QueryClientProvider>,
    );

    const textarea = getByPlaceholderText(/Message/) as HTMLTextAreaElement;
    expect(textarea.style.height).not.toBe("24px");

    // 1. Autocomplete index reset on narrowing: move to Beta Bot (index 1), then narrow to @Alp -> resets to 0
    rtl.fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
    const mentionSelection = trackSelection(
      rtl.within(document.body).getByTestId("composer-mention-menu"),
    );
    rtl.fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(mentionSelection).toEqual([1]);
    rtl.fireEvent.change(textarea, { target: { value: "@Alp", selectionStart: 4 } });
    await rtl.waitFor(() => expect(getByText("Alpha Bot")).toBeTruthy());
    rtl.fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("@Alpha Bot ");

    // Command autocomplete narrowing resets index to 0
    rtl.fireEvent.change(textarea, { target: { value: "/", selectionStart: 1 } });
    const commandSelection = trackSelection(
      rtl.within(document.body).getByTestId("composer-command-menu"),
    );
    rtl.fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(commandSelection).toEqual([1]);
    rtl.fireEvent.change(textarea, { target: { value: "/rev", selectionStart: 4 } });
    rtl.fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toContain("/review");

    // 2. Multiline auto-grow resize
    Object.defineProperty(textarea, "scrollHeight", { value: 96, configurable: true });
    rtl.fireEvent.change(textarea, {
      target: { value: "line 1\nline 2\nline 3", selectionStart: 20 },
    });
    expect(textarea.style.height).toBe("96px");

    // 3. Per-conversation draft & attachments isolation
    const fileA = new File(["img"], "ch-a.png", { type: "image/png" });
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => "blob:draft-a";
    URL.revokeObjectURL = () => {};
    try {
      rtl.fireEvent.paste(textarea, { clipboardData: { files: [fileA] } });
      await rtl.waitFor(() => expect(getByText("ch-a.png")).toBeTruthy());

      rerender(
        <QueryClientProvider client={qc}>
          <Composer
            conversation={{ type: "channel", id: "ch_b", label: "#b" }}
            draftKey="u1:channel:ch_b"
            mentionAgents={agents}
            onSend={async (body) => ({
              id: "m_2",
              orgId: "org_1",
              conversationType: "channel",
              conversationId: "ch_b",
              senderType: "user",
              senderId: "u1",
              kind: "text",
              body,
              metadata: {},
              replyToId: null,
              attachments: [],
              createdAt: 1,
              updatedAt: 1,
            })}
          />
        </QueryClientProvider>,
      );

      expect((getByPlaceholderText(/Message/) as HTMLTextAreaElement).value).toBe("");
      expect(queryByText("ch-a.png")).toBeNull();

      rerender(
        <QueryClientProvider client={qc}>
          <Composer
            conversation={{ type: "channel", id: "ch_a", label: "#a" }}
            draftKey="u1:channel:ch_a"
            mentionAgents={agents}
            onSend={async (body) => ({
              id: "m_3",
              orgId: "org_1",
              conversationType: "channel",
              conversationId: "ch_a",
              senderType: "user",
              senderId: "u1",
              kind: "text",
              body,
              metadata: {},
              replyToId: null,
              attachments: [],
              createdAt: 1,
              updatedAt: 1,
            })}
          />
        </QueryClientProvider>,
      );

      expect((getByPlaceholderText(/Message/) as HTMLTextAreaElement).value).toBe(
        "line 1\nline 2\nline 3",
      );
      expect(getByText("ch-a.png")).toBeTruthy();
      useChatStore.getState().reset();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("autocomplete places the caret before the next keystroke in chat and forum posts", async () => {
    const { Composer } = await import("../src/components/chat/Composer.tsx");
    const { ThreadForumComposer } = await import("../src/components/shell/ThreadForumComposer.tsx");
    const agents = [makeAgent({ name: "Bot2", handle: "bot2" })];
    const unexpectedSubmit = async (): Promise<never> => {
      throw new Error("Autocomplete must not submit");
    };
    const view = rtl.render(
      <QueryClientProvider client={makeQueryClient()}>
        <Composer
          conversation={{ type: "channel", id: "ch_1", label: "#chat" }}
          mentionAgents={agents}
          onSend={unexpectedSubmit}
        />
        <ThreadForumComposer
          channelId="ch_1"
          mentionAgents={agents}
          onCreateThread={unexpectedSubmit}
          onCreated={() => {}}
          onError={() => {}}
        />
      </QueryClientProvider>,
    );
    for (const label of ["Message", "Post body"]) {
      const box = view.getByLabelText(label) as HTMLTextAreaElement;
      rtl.fireEvent.change(box, { target: { value: "@bot suffix", selectionStart: 4 } });
      rtl.fireEvent.mouseDown(view.getByText("Bot2"));
      expect(box.value).toBe("@Bot2  suffix");
      expect(document.activeElement).toBe(box);
      expect(box.selectionStart).toBe(6);
      expect(box.selectionEnd).toBe(6);
      rtl.fireEvent.change(box, { target: { value: "@Bot2 only suffix", selectionStart: 10 } });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(box.selectionStart).toBe(10);
    }
  });

  test("renders all @ mention (>6) and / command (>8) candidates in scrollable menus", async () => {
    const { Composer } = await import("../src/components/chat/Composer.tsx");
    const manyAgents = Array.from({ length: 10 }, (_, idx) => ({
      id: `ag_${idx + 1}`,
      name: `Agent ${idx + 1}`,
      handle: `agent_${idx + 1}`,
      kind: "fake" as const,
    }));
    const manySkills: ConversationSkill[] = Array.from({ length: 12 }, (_, idx) => ({
      name: `skill-${idx + 1}`,
      description: `Run skill ${idx + 1}`,
      source: "skill",
      agentId: "ag_1",
      agentHandle: "agent_1",
      agentName: "Agent 1",
    }));

    const qc = makeQueryClient();
    const { getByPlaceholderText, getByTestId, getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <Composer
          conversation={{ type: "channel", id: "ch_many", label: "#many" }}
          mentionAgents={manyAgents}
          fetchSkills={async () => manySkills}
          onSend={async () => ({
            id: "m_many",
            orgId: "org_1",
            conversationType: "channel",
            conversationId: "ch_many",
            senderType: "user",
            senderId: "u_1",
            kind: "text",
            body: "",
            metadata: {},
            replyToId: null,
            attachments: [],
            createdAt: 1,
            updatedAt: 1,
          })}
        />
      </QueryClientProvider>,
    );

    const textarea = getByPlaceholderText(/Message/) as HTMLTextAreaElement;

    // @ mentions: all 10 agents present and menu uses ScrollArea viewport
    rtl.fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
    const mentionMenu = await rtl.waitFor(() => getByTestId("composer-mention-menu"));
    const mentionViewport = mentionMenu.querySelector('[data-slot="scroll-area-viewport"]');
    expect(mentionViewport).toBeTruthy();
    expect(mentionViewport?.className).toContain("max-h-60");
    expect(mentionMenu.querySelectorAll("button").length).toBe(10);
    expect(getByText("Agent 10")).toBeTruthy();

    // Navigate with ArrowDown past the 6th candidate and select Agent 8
    for (let i = 0; i < 7; i++) {
      rtl.fireEvent.keyDown(textarea, { key: "ArrowDown" });
    }
    rtl.fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toContain("@Agent 8");

    // / commands: all builtin + 12 skills (>8) present and menu uses ScrollArea viewport
    rtl.fireEvent.change(textarea, { target: { value: "/", selectionStart: 1 } });
    const cmdMenu = await rtl.waitFor(() => getByTestId("composer-command-menu"));
    await rtl.waitFor(() => {
      expect(getByText("/skill-12")).toBeTruthy();
    });
    const cmdViewport = cmdMenu.querySelector('[data-slot="scroll-area-viewport"]');
    expect(cmdViewport).toBeTruthy();
    expect(cmdViewport?.className).toContain("max-h-64");
    expect(cmdMenu.querySelectorAll("button").length).toBeGreaterThanOrEqual(12);
  });
});
