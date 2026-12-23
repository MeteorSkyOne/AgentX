import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Agent, Message } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

function makeAgent(): Agent {
  return {
    id: "ag_1",
    orgId: "org_1",
    kind: "claude",
    name: "Claude",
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
  };
}

function makeMessage(id: string, body: string, senderType: "user" | "agent" = "user"): Message {
  return {
    id,
    orgId: "org_1",
    conversationType: "channel",
    conversationId: "ch_1",
    senderType,
    senderId: senderType === "agent" ? "ag_1" : "usr_1",
    kind: "text",
    body,
    metadata: {},
    replyToId: null,
    attachments: [],
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe("ChatView integration", () => {
  const origFetch = globalThis.fetch;
  const origConfirm = globalThis.confirm;
  const queryClients: QueryClient[] = [];

  function makeQueryClient() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    queryClients.push(qc);
    return qc;
  }

  beforeEach(async () => {
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");
    const { useChatStore } = await import("../src/stores/chatStore.ts");
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");

    useAuthStore.getState().clearSession();
    useNavStore.getState().reset();
    useStreamStore.getState().reset();
    useChatStore.getState().reset();
    usePreferencesStore.getState().reset();
  });

  afterEach(() => {
    while (queryClients.length > 0) {
      queryClients.pop()?.clear();
    }
    globalThis.fetch = origFetch;
    globalThis.confirm = origConfirm;
  });

  test("renders empty prompt when no conversation is selected", async () => {
    const { ChatView } = await import("../src/components/ChatView.tsx");
    const qc = makeQueryClient();
    const { getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <ChatView />
      </QueryClientProvider>,
    );
    expect(getByText(/Select or create a project and channel/i)).toBeTruthy();
  });

  test("loads conversation data, sends, edits, deletes, retries, answers questions, cancels runs, and handles quote action", async () => {
    const { ChatView } = await import("../src/components/ChatView.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");
    const { emitWebAction } = await import("../src/stores/webEventHub.ts");

    useAuthStore.getState().setSession("tok_1", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });
    useAuthStore.getState().setOrgId("org_1");
    useNavStore.getState().selectChannel("prj_1", "ch_1");

    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    globalThis.confirm = () => true;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        "http://localhost",
      );
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname, body });

      if (url.pathname.endsWith("/me/preferences")) {
        return Response.json({
          showTtft: true,
          showTps: true,
          hideAvatars: false,
          theme: "dark",
          density: "comfortable",
        });
      }
      if (url.pathname.endsWith("/agents")) return Response.json([makeAgent()]);
      if (url.pathname.endsWith("/projects")) {
        return Response.json([
          {
            id: "prj_1",
            orgId: "org_1",
            name: "App",
            workspaceId: "ws_1",
            createdBy: "usr_1",
            createdAt: 1000,
            updatedAt: 1000,
          },
        ]);
      }
      if (url.pathname.endsWith("/workspaces")) {
        return Response.json([
          {
            id: "ws_1",
            orgId: "org_1",
            type: "local",
            name: "Repo",
            path: "/repo",
            config: {},
            createdBy: "usr_1",
            createdAt: 1000,
            updatedAt: 1000,
          },
        ]);
      }
      if (url.pathname.endsWith("/messages") && method === "GET") {
        if (url.searchParams.has("before")) {
          return Response.json([makeMessage("m_before", "Earlier", "user")]);
        }
        const extra = Array.from({ length: 29 }, (_, i) =>
          makeMessage(`m_old_${i}`, `Old ${i}`, "user"),
        );
        return Response.json([
          ...extra,
          makeMessage("m1", "Hi", "user"),
          {
            ...makeMessage("m2", "Hello from bot", "agent"),
            metadata: {
              process: [
                { type: "tool_call", toolName: "Agent", toolCallId: "sa_cv" },
                { type: "subagent_started", toolCallId: "sa_cv" },
                {
                  type: "tool_call",
                  toolName: "bash",
                  toolCallId: "c_cv",
                  parentToolCallId: "sa_cv",
                },
              ],
            },
          },
        ]);
      }
      if (url.pathname.endsWith("/messages") && method === "POST") {
        return Response.json(makeMessage("m3", body.body, "user"), { status: 201 });
      }
      const msgIdMatch = url.pathname.match(/\/messages\/([^/]+)$/);
      if (msgIdMatch?.[1] && method === "PATCH") {
        return Response.json(makeMessage(msgIdMatch[1], body.body, "user"));
      }
      if (msgIdMatch?.[1] && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith("/active-runs")) return Response.json([]);
      if (url.pathname.endsWith("/input-requests")) return Response.json([]);
      if (url.pathname.endsWith("/queue")) {
        return Response.json([
          {
            queueId: "q1",
            messageId: "m1",
            agentId: "ag_1",
            body: "Queued",
            canSteer: true,
            createdAt: 1000,
          },
        ]);
      }
      if (url.pathname.endsWith("/skills")) return Response.json([]);
      if (url.pathname.endsWith("/background-tasks")) return Response.json([]);
      if (url.pathname.endsWith("/steer")) {
        return new Response("steer error", { status: 500 });
      }
      return Response.json({ ok: true, canceled: true, stopped: true });
    }) as typeof fetch;

    const qc = makeQueryClient();
    const { getByText, getByPlaceholderText, getByRole, getAllByRole } = rtl.render(
      <QueryClientProvider client={qc}>
        <ChatView />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => {
      expect(getByText("Hello from bot")).toBeTruthy();
      expect(getByText("Queued")).toBeTruthy();
    });

    // Load earlier messages + Retry while m2 is trailing agent message
    rtl.fireEvent.click(getByRole("button", { name: "Load earlier messages" }));
    await rtl.waitFor(() => {
      expect(getByText("Earlier")).toBeTruthy();
    });
    rtl.fireEvent.click(getByRole("button", { name: "Retry" }));
    await rtl.waitFor(() => {
      expect(calls.some((c) => c.path.endsWith("/retry"))).toBe(true);
    });

    // Quote via webEventHub
    rtl.act(() => {
      emitWebAction("composer:quoteMessage", { messageId: "m1", author: "You", excerpt: "Hi" });
    });
    expect(getByText(/Replying to You/)).toBeTruthy();

    // Send message (first trigger $ skills fetch in ChatView)
    const box = getByPlaceholderText(/Message/);
    rtl.fireEvent.change(box, { target: { value: "$", selectionStart: 1 } });
    await rtl.waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "GET",
          path: "/api/core/conversations/channel/ch_1/skills",
        }),
      ),
    );
    rtl.fireEvent.change(box, { target: { value: "New message", selectionStart: 11 } });
    rtl.fireEvent.click(getByRole("button", { name: "Send" }));
    // A text-only lookup also matches the unsent draft inside the textarea.
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    await rtl.waitFor(() => expect(row("m3")?.textContent).toContain("New message"));
    expect(calls).toContainEqual({
      method: "POST",
      path: "/api/core/conversations/channel/ch_1/messages",
      body: { body: "New message", replyToId: "m1" },
    });

    // The first row is an older message loaded during pagination.
    const originalRow = row("m1");
    if (!originalRow) throw new Error("Missing message m1");
    rtl.fireEvent.click(rtl.within(originalRow).getByRole("button", { name: "Edit message" }));
    rtl.fireEvent.change(getByRole("textbox", { name: "Message body" }), {
      target: { value: "Hi edited" },
    });
    rtl.fireEvent.click(getByRole("button", { name: "Save" }));
    await rtl.waitFor(() => {
      expect(rtl.within(document.body).queryByRole("textbox", { name: "Message body" })).toBeNull();
      expect(row("m1")?.textContent).toContain("Hi edited");
    });

    expect(calls).toContainEqual({
      method: "PATCH",
      path: "/api/core/messages/m1",
      body: { body: "Hi edited" },
    });

    // Steer the queued prompt
    const steerBtn = getByRole("button", { name: "Steer into current turn" });
    rtl.fireEvent.click(steerBtn);
    await rtl.waitFor(() => {
      expect(calls.some((c) => c.path.endsWith("/queue/q1/steer"))).toBe(true);
    });

    // Active run cancel + subagent stop + question response
    rtl.act(() => {
      useStreamStore
        .getState()
        .applyEvent(
          "run.started",
          { runId: "r1", agentId: "ag_1" },
          { conversationType: "channel", conversationId: "ch_1" },
        );
      useStreamStore.getState().applyEvent(
        "run.delta",
        {
          runId: "r1",
          agentId: "ag_1",
          text: "",
          process: [
            { type: "tool_call", toolName: "Agent", toolCallId: "sa_live" },
            { type: "subagent_started", toolCallId: "sa_live" },
            {
              type: "tool_call",
              toolName: "bash",
              toolCallId: "c_live",
              parentToolCallId: "sa_live",
            },
          ],
        },
        { conversationType: "channel", conversationId: "ch_1" },
      );
      useStreamStore.getState().applyEvent(
        "run.input_request",
        {
          runId: "r1",
          agentId: "ag_1",
          questionId: "q_live",
          question: "Continue?",
          options: [{ label: "yes" }],
        },
        { conversationType: "channel", conversationId: "ch_1" },
      );
    });

    rtl.fireEvent.click(rtl.within(document.body).getByTitle("Stop subagent"));
    await rtl.waitFor(() => {
      expect(getByText("Claude is typing")).toBeTruthy();
      expect(calls).toContainEqual({
        method: "POST",
        path: "/api/core/conversations/channel/ch_1/subagents/stop",
        body: { subagentId: "sa_live" },
      });
    });

    const cancelBtn = getByRole("button", { name: "Cancel ag_1" });
    rtl.fireEvent.click(cancelBtn);
    await rtl.waitFor(() => {
      expect(calls.some((c) => c.path.endsWith("/cancel"))).toBe(true);
    });

    rtl.fireEvent.click(getByRole("button", { name: "yes" }));
    const sendBtns = getAllByRole("button", { name: "Send" });
    const questionSend = sendBtns[0];
    if (!questionSend) throw new Error("Missing question send");
    rtl.fireEvent.click(questionSend);
    await rtl.waitFor(() => {
      expect(calls).toContainEqual({
        method: "POST",
        path: "/api/core/conversations/channel/ch_1/input-response",
        body: { questionId: "q_live", answer: "yes" },
      });
    });

    // Delete queued prompt & delete message
    const origConfirm = window.confirm;
    window.confirm = () => true;
    try {
      await rtl.waitFor(() => {
        const removeQueueBtn = getByRole("button", {
          name: "Remove from queue",
        }) as HTMLButtonElement;
        expect(removeQueueBtn.disabled).toBe(false);
      });
      rtl.fireEvent.click(getByRole("button", { name: "Remove from queue" }));
      await rtl.waitFor(() => {
        expect(calls.some((c) => c.method === "DELETE" && c.path.endsWith("/queue/q1"))).toBe(true);
      });

      rtl.fireEvent.click(rtl.within(originalRow).getByRole("button", { name: "Delete message" }));
      await rtl.waitFor(() => expect(row("m1")).toBeNull());
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/api/core/messages/m1")).toBe(
        true,
      );
    } finally {
      window.confirm = origConfirm;
    }

    // Empty conversation view + session reset event
    const { emitWebSessionReset } = await import("../src/stores/webEventHub.ts");
    await rtl.act(async () => {
      await emitWebSessionReset();
      useNavStore.getState().reset();
    });
    expect(getByText("Select or create a project and channel to start chatting.")).toBeTruthy();
  });

  test("shows unread divider on return when new messages arrived after lastReadMessageId", async () => {
    const { ChatView } = await import("../src/components/ChatView.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useChatStore } = await import("../src/stores/chatStore.ts");

    useAuthStore.getState().setSession("tok_u", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });
    useAuthStore.getState().setOrgId("org_1");
    useNavStore.getState().selectChannel("prj_1", "ch_u");
    useChatStore.getState().markConversationRead("usr_1:channel:ch_u", "m_seen");

    globalThis.fetch = (async (input: string | Request | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        "http://localhost",
      );
      if (url.pathname.endsWith("/preferences")) {
        return Response.json({
          showTtft: true,
          showTps: true,
          hideAvatars: false,
          theme: "dark",
          density: "comfortable",
        });
      }
      if (url.pathname.endsWith("/agents")) return Response.json([makeAgent()]);
      if (url.pathname.endsWith("/projects")) return Response.json([]);
      if (url.pathname.endsWith("/workspaces")) return Response.json([]);
      if (url.pathname.endsWith("/messages")) {
        return Response.json([
          makeMessage("m_seen", "Already read", "user"),
          makeMessage("m_unseen", "Arrived while away", "agent"),
        ]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const qc = makeQueryClient();
    const { getByTestId, getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <ChatView />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => {
      expect(getByText("Arrived while away")).toBeTruthy();
      expect(getByTestId("unread-divider")).toBeTruthy();
    });

    const lastRead = () => useChatStore.getState().lastReadMessageIdByConv["usr_1:channel:ch_u"];
    expect(lastRead()).toBe("m_seen");
    const scroller = getByTestId("chat-scroll-container");
    Object.defineProperties(scroller, {
      scrollHeight: { value: 800, configurable: true },
      clientHeight: { value: 400, configurable: true },
      scrollTop: { value: 400, configurable: true },
    });
    rtl.fireEvent.scroll(scroller);
    expect(lastRead()).toBe("m_unseen");
  });
});
