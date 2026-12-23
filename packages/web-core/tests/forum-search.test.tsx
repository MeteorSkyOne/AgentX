import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Agent, ProjectSearchHit, Thread } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment, resetChatTestStores } from "./setup-dom.ts";

const { downloads } = installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

const threads: [Thread, Thread] = [
  {
    id: "thr_1",
    orgId: "org_1",
    projectId: "prj_1",
    channelId: "ch_forum",
    title: "Kernel Migration Plan",
    createdBy: "usr_1",
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
  },
  {
    id: "thr_2",
    orgId: "org_1",
    projectId: "prj_1",
    channelId: "ch_forum",
    title: "Old Archived Post",
    createdBy: "usr_1",
    archivedAt: 3000,
    createdAt: 1000,
    updatedAt: 3000,
  },
];

const agents: Agent[] = [
  {
    id: "ag_1",
    orgId: "org_1",
    kind: "claude",
    name: "Claude Code",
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
  },
];

describe("ThreadForum, PostShareActions & ProjectSearchDialog (M-FE3 TDD)", () => {
  const origFetch = globalThis.fetch;
  const origConfirm = globalThis.confirm;
  const origCreateObjectUrl = URL.createObjectURL;
  const origRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(async () => {
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");

    useAuthStore.getState().clearSession();
    useAuthStore.getState().setSession("tok_1", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });
    useNavStore.getState().reset();
    useNavStore.getState().selectChannel("prj_1", "ch_forum");
  });

  afterEach(async () => {
    rtl.cleanup();
    globalThis.fetch = origFetch;
    globalThis.confirm = origConfirm;
    URL.createObjectURL = origCreateObjectUrl;
    URL.revokeObjectURL = origRevokeObjectUrl;
    await resetChatTestStores();
  });

  test("ThreadForum filters, toggles archived, edits/archives/creates with autocomplete & errors", async () => {
    const { ThreadForum } = await import("../src/components/shell/ThreadForum.tsx");
    globalThis.confirm = () => true;
    URL.createObjectURL = () => "blob:mock-preview";
    URL.revokeObjectURL = () => {};

    let selectedThreadId = "";
    let createdCall: { title: string; body?: string; files?: File[] } | null = null;
    let failCreate = true;
    let failUpdate = true;
    let failArchive = true;
    const archived: string[] = [];
    const updates: Array<{ id: string; title?: string }> = [];

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const {
      getByText,
      queryByText,
      getByPlaceholderText,
      getByLabelText,
      getByRole,
      getAllByRole,
      queryByLabelText,
      container,
    } = rtl.render(
      <QueryClientProvider client={qc}>
        <ThreadForum
          channelId="ch_forum"
          threads={threads}
          mentionAgents={agents}
          onSelectThread={(thr) => {
            selectedThreadId = thr.id;
          }}
          onCreateThread={async (opts) => {
            if (failCreate) {
              failCreate = false;
              throw new Error("Create post error");
            }
            createdCall = opts;
            return {
              ...threads[0],
              id: "thr_new",
              title: opts.title,
            };
          }}
          onUpdateThread={async (id, patch) => {
            if (failUpdate) {
              failUpdate = false;
              throw new Error("Update post error");
            }
            updates.push({ id, title: patch.title });
            return { ...threads[0], title: patch.title ?? threads[0].title };
          }}
          onArchiveThread={async (thread) => {
            if (failArchive) {
              failArchive = false;
              throw new Error("Archive post error");
            }
            archived.push(thread.id);
          }}
        />
      </QueryClientProvider>,
    );

    expect(getByText("Kernel Migration Plan")).toBeTruthy();
    expect(queryByText("Old Archived Post")).toBeNull();

    // Toggle archived & filter empty state
    rtl.fireEvent.click(getByLabelText("Show archived posts"));
    expect(getByText("Old Archived Post")).toBeTruthy();

    rtl.fireEvent.change(getByPlaceholderText("Filter posts..."), {
      target: { value: "NoSuchPost" },
    });
    expect(getByText("No posts match")).toBeTruthy();
    rtl.fireEvent.change(getByPlaceholderText("Filter posts..."), { target: { value: "" } });

    // Edit post: Escape, Cancel, error, then success
    rtl.fireEvent.click(getAllByRole("button", { name: "Edit post" })[0] as HTMLElement);
    rtl.fireEvent.keyDown(getByLabelText("Edit post title"), { key: "Escape" });
    expect(queryByLabelText("Edit post title") === null).toBe(true);

    rtl.fireEvent.click(getAllByRole("button", { name: "Edit post" })[0] as HTMLElement);
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
    expect(queryByLabelText("Edit post title") === null).toBe(true);

    rtl.fireEvent.click(getAllByRole("button", { name: "Edit post" })[0] as HTMLElement);
    rtl.fireEvent.change(getByLabelText("Edit post title"), { target: { value: "RFC v2" } });
    rtl.fireEvent.keyDown(getByLabelText("Edit post title"), { key: "Enter" });
    await rtl.waitFor(() => expect(getByText("Update post error")).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Save post" }));
    await rtl.waitFor(() => expect(queryByLabelText("Edit post title") === null).toBe(true));

    expect(updates).toEqual([{ id: "thr_1", title: "RFC v2" }]);

    // Archive post error & success
    rtl.fireEvent.click(getAllByRole("button", { name: "Archive post" })[0] as HTMLElement);
    await rtl.waitFor(() => expect(getByText("Archive post error")).toBeTruthy());
    rtl.fireEvent.click(getAllByRole("button", { name: "Archive post" })[0] as HTMLElement);

    await rtl.waitFor(() => expect(archived).toEqual(["thr_1"]));

    // Repositioning the caret by mouse and keyboard must update mention suggestions.
    const bodyEl = getByPlaceholderText("Body") as HTMLTextAreaElement;
    const draft = "Please review @Cl";
    rtl.fireEvent.change(bodyEl, { target: { value: draft, selectionStart: draft.length } });
    expect(getByText("Claude Code")).toBeTruthy();
    bodyEl.setSelectionRange(0, 0);
    rtl.fireEvent.click(bodyEl);
    expect(queryByText("Claude Code")).toBeNull();
    bodyEl.setSelectionRange(draft.length, draft.length);
    rtl.fireEvent.keyUp(bodyEl, { key: "End" });
    expect(getByText("Claude Code")).toBeTruthy();
    rtl.fireEvent.keyDown(bodyEl, { key: "Enter" });
    expect(bodyEl.value.trim()).toBe("Please review @Claude Code");

    // Create with the actual autocomplete result and retry after a failed upload.
    rtl.fireEvent.change(getByPlaceholderText("Title"), { target: { value: "Attachment Thread" } });
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    rtl.fireEvent.change(fileInput, { target: { files: [file] } });
    expect(getByText("notes.txt")).toBeTruthy();

    rtl.fireEvent.click(getByRole("button", { name: "Create post" }));
    await rtl.waitFor(() => expect(getByText("Create post error")).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Create post" }));
    await rtl.waitFor(() => {
      expect(createdCall?.title).toBe("Attachment Thread");
      expect(createdCall?.body).toBe("Please review @claude");
      expect(createdCall?.files?.length).toBe(1);
      expect(selectedThreadId).toBe("thr_new");
    });

    // Click thread directly to exercise onSelectThread
    rtl.fireEvent.click(getByText("Kernel Migration Plan"));
    expect(selectedThreadId).toBe("thr_1");
  });

  test("PostShareActions copies ID, exports markdown, and surfaces export/clipboard errors", async () => {
    const { postExportFilename, PostShareActions, SHARE_TIMERS } = await import(
      "../src/components/shell/PostShareActions.tsx"
    );
    const originalRevoke = SHARE_TIMERS.revokeMs;
    const revoked: string[] = [];
    SHARE_TIMERS.revokeMs = 0;
    try {
      expect(postExportFilename({ id: "thr_1", title: "???" })).toBe("thr_1.md");

      const exportUrls: string[] = [];
      let copiedText = "";
      let failCopy = true;
      let failExport = true;

      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text: string) => {
            if (failCopy) {
              failCopy = false;
              throw new Error("no clipboard");
            }
            copiedText = text;
          },
        },
        configurable: true,
      });
      URL.createObjectURL = () => "blob:export-md";
      URL.revokeObjectURL = (url) => {
        revoked.push(url);
      };

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        exportUrls.push(url);
        if (failExport) {
          failExport = false;
          return new Response("export fail", { status: 500 });
        }
        return new Response("# Kernel Migration Plan\n\nContent", {
          status: 200,
          headers: { "content-type": "text/markdown" },
        });
      }) as typeof fetch;

      const { getByRole, getByLabelText, getByText, queryByRole } = rtl.render(
        <PostShareActions thread={threads[0]} />,
      );

      rtl.fireEvent.click(getByRole("button", { name: "Copy post ID" }));
      rtl.fireEvent.click(getByRole("button", { name: "Copy post ID" }));
      await rtl.waitFor(() => expect(copiedText).toBe("thr_1"));

      rtl.fireEvent.click(getByRole("button", { name: "Export post as Markdown" }));
      rtl.fireEvent.click(getByLabelText("Include thinking and tool calls"));
      rtl.fireEvent.click(getByRole("button", { name: "Export" }));
      await rtl.waitFor(() => expect(getByText(/HTTP 500/)).toBeTruthy());

      rtl.fireEvent.click(getByRole("button", { name: "Export" }));
      await rtl.waitFor(() => expect(revoked).toEqual(["blob:export-md"]));
      expect(downloads).toEqual(["Kernel-Migration-Plan-thr_1.md"]);
      expect(exportUrls).toHaveLength(2);
      expect(exportUrls[1]).toContain("/api/core/threads/thr_1/export?format=markdown&process=1");
      expect(queryByRole("dialog")).toBeNull();

      rtl.fireEvent.click(getByRole("button", { name: "Export post as Markdown" }));
      rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
      expect(queryByRole("dialog")).toBeNull();
      rtl.fireEvent.click(getByRole("button", { name: "Export post as Markdown" }));
      rtl.fireEvent.keyDown(getByRole("dialog"), { key: "Escape" });
      await rtl.waitFor(() => expect(queryByRole("dialog")).toBeNull());
    } finally {
      SHARE_TIMERS.revokeMs = originalRevoke;
    }
  });

  test("ProjectSearchDialog handles empty project, no results, keyboard arrows, and jump to hit", async () => {
    const { ProjectSearchDialog } = await import("../src/components/shell/ProjectSearchDialog.tsx");
    const { useNavStore } = await import("../src/stores/navStore.ts");

    const hits: ProjectSearchHit[] = [
      {
        kind: "message",
        threadId: "thr_99",
        channelId: "ch_forum",
        channelName: "rfcs",
        threadTitle: "Auth Spec",
        messageId: "msg_5",
        snippet: "...found matching token handling...",
        createdAt: 2000,
      },
      {
        kind: "thread",
        threadId: "thr_100",
        channelId: "ch_forum",
        channelName: "rfcs",
        threadTitle: "Token Rotation",
        snippet: "Thread title match",
        createdAt: 2001,
      },
    ];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("q=none")) {
        return Response.json({ hits: [] });
      }
      if (url.includes("/api/core/projects/prj_1/search")) {
        return Response.json({ hits });
      }
      return Response.json({});
    }) as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const emptyView = rtl.render(
      <QueryClientProvider client={qc}>
        <ProjectSearchDialog open={true} onOpenChange={() => {}} projectId={null} />
      </QueryClientProvider>,
    );
    expect(emptyView.getByText("Select a project first to search.")).toBeTruthy();
    emptyView.unmount();

    let open = true;
    const { getByPlaceholderText, getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <ProjectSearchDialog
          open={open}
          onOpenChange={(next) => {
            open = next;
          }}
          projectId="prj_1"
          projectName="Alpha"
        />
      </QueryClientProvider>,
    );

    const searchInput = getByPlaceholderText("Search threads and messages...");
    rtl.fireEvent.change(searchInput, { target: { value: "none" } });
    await rtl.waitFor(() => expect(getByText("No matching threads or messages.")).toBeTruthy());

    rtl.fireEvent.change(searchInput, { target: { value: "token" } });
    await rtl.waitFor(() => expect(getByText("Auth Spec")).toBeTruthy());

    rtl.fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    rtl.fireEvent.keyDown(searchInput, { key: "ArrowUp" });
    rtl.fireEvent.keyDown(searchInput, { key: "Enter" });

    expect(useNavStore.getState().channelId).toBe("ch_forum");
    expect(useNavStore.getState().threadId).toBe("thr_99");
    expect(open).toBe(false);

    rtl.fireEvent.mouseMove(getByText("Token Rotation"));
    expect(rtl.within(document.body).getByRole("option", { selected: true }).textContent).toContain(
      "Token Rotation",
    );
    rtl.fireEvent.click(getByText("Token Rotation"));
    expect(useNavStore.getState().threadId).toBe("thr_100");
  });
});
