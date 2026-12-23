import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "../../../packages/web-core/tests/setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let webCore: typeof import("@agentx/web-core");
let notesWeb: typeof import("../src/web/index.ts");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  webCore = await import("@agentx/web-core");
  notesWeb = await import("../src/web/index.ts");
});

describe("@agentx/plugin-example-notes UI (M-FE6c TDD)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    rtl.cleanup();
    globalThis.fetch = originalFetch;
    webCore.useSlotStore.getState().clear();
  });

  test("registerExampleNotesWebPlugin registers nav.projectViews slot and disposes cleanly", async () => {
    const dispose = notesWeb.registerExampleNotesWebPlugin({
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
    });
    expect(
      webCore.useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .some((s) => s.id === "example-notes" && s.label === "Notes"),
    ).toBe(true);
    await dispose();
    expect(webCore.useSlotStore.getState().getSlot("nav.projectViews")).toHaveLength(0);
  });

  test("NotesView lists, creates, and deletes notes and handles API errors", async () => {
    let notes = [{ id: "note_1", title: "Initial", body: "First note", createdAt: 1 }];
    const writes: unknown[] = [];
    let failSave = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname.endsWith("/notes") && method === "GET") {
        return Response.json({ notes });
      }
      if (url.pathname.endsWith("/notes") && method === "POST") {
        if (failSave) return new Response("err", { status: 500 });
        const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; body: string };
        writes.push(body);
        const created = {
          id: `note_${notes.length + 1}`,
          title: body.title,
          body: body.body,
          createdAt: Date.now(),
        };
        notes = [created, ...notes];
        return Response.json(created, { status: 201 });
      }
      if (url.pathname.includes("/notes/") && method === "DELETE") {
        const id = url.pathname.split("/").pop() ?? "";
        notes = notes.filter((n) => n.id !== id);
        return Response.json({ deleted: true });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { getByText, getByPlaceholderText, getByRole, queryByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <notesWeb.NotesView token="tok_1" orgId="org_1" />
      </QueryClientProvider>,
    );

    expect(getByText("Plugin Slot: Example Notes")).toBeTruthy();
    await rtl.waitFor(() => expect(getByText("Initial")).toBeTruthy());

    // The form must prevent navigation without posting an empty note.
    const title = getByPlaceholderText("Note title");
    const form = title.closest("form");
    if (!form) throw new Error("Missing note form");
    // Flush the submit before editing the title so a pending write cannot pick up the next draft.
    await rtl.act(async () => {
      expect(rtl.fireEvent.submit(form)).toBe(false);
    });
    expect(writes).toEqual([]);

    // Create note
    rtl.fireEvent.change(getByPlaceholderText("Note title"), { target: { value: "Design Doc" } });
    rtl.fireEvent.change(getByPlaceholderText("Body"), { target: { value: "OKLCH tokens" } });
    rtl.fireEvent.click(getByRole("button", { name: "Add Note" }));
    await rtl.waitFor(() => expect(getByText("Design Doc")).toBeTruthy());

    expect(writes).toEqual([{ title: "Design Doc", body: "OKLCH tokens" }]);
    expect(getByText("OKLCH tokens")).toBeTruthy();

    // Delete note
    const added = getByText("Design Doc").closest("li");
    if (!added) throw new Error("Missing added note");
    rtl.fireEvent.click(rtl.within(added).getByRole("button", { name: "Delete" }));
    await rtl.waitFor(() => expect(queryByText("Design Doc") === null).toBe(true));

    // Error state on create
    failSave = true;
    rtl.fireEvent.change(getByPlaceholderText("Note title"), { target: { value: "Broken" } });
    rtl.fireEvent.click(getByRole("button", { name: "Add Note" }));
    await rtl.waitFor(() =>
      expect(getByRole("alert").textContent).toContain("Failed to save note (500)"),
    );
  });
});
