import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { installDomTestEnvironment } from "../../../packages/web-core/tests/setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type StageEntry = {
  stage: {
    id: string;
    orgId: string;
    projectId: string;
    name: string;
    description: string;
    status: "active" | "completed";
    position: number;
    createdAt: number;
    updatedAt: number;
  };
  tasks: Array<{
    id: string;
    orgId: string;
    stageId: string;
    title: string;
    description: string;
    completed: boolean;
    position: number;
    createdAt: number;
    updatedAt: number;
  }>;
};

function createRoadmapMockFetch(
  data: StageEntry[],
  hooks?: {
    shouldFailNextTask?: () => boolean;
  },
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "GET" && url.endsWith("/projects/prj_1")) {
      return jsonResponse({ projectId: "prj_1", stages: structuredClone(data) });
    }
    if (method === "POST" && url.endsWith("/projects/prj_1/stages")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
      const created: StageEntry = {
        stage: {
          id: `stg_${data.length + 1}`,
          orgId: "org_1",
          projectId: "prj_1",
          name: body.name,
          description: "",
          status: "active",
          position: data.length,
          createdAt: 2000,
          updatedAt: 2000,
        },
        tasks: [],
      };
      data.push(created);
      return jsonResponse({ stage: created.stage }, 201);
    }
    if (method === "PUT" && url.endsWith("/projects/prj_1/stages/reorder")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { ids: string[] };
      data.sort((a, b) => body.ids.indexOf(a.stage.id) - body.ids.indexOf(b.stage.id));
      return jsonResponse({ stages: structuredClone(data) });
    }
    if (method === "POST" && url.includes("/stages/") && url.endsWith("/move")) {
      const id = url.split("/stages/")[1]?.split("/")[0] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as { direction: "up" | "down" };
      const idx = data.findIndex((s) => s.stage.id === id);
      const swapIdx = body.direction === "up" ? idx - 1 : idx + 1;
      if (idx >= 0 && swapIdx >= 0 && swapIdx < data.length) {
        const a = data[idx];
        const b = data[swapIdx];
        if (a && b) {
          data[idx] = b;
          data[swapIdx] = a;
        }
      }
      return jsonResponse({ stages: structuredClone(data) });
    }
    if (method === "PATCH" && url.includes("/stages/")) {
      const id = url.split("/stages/")[1] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        name?: string;
        description?: string;
        status?: "active" | "completed";
      };
      const entry = data.find((s) => s.stage.id === id);
      if (entry) {
        if (body.name !== undefined) entry.stage.name = body.name;
        if (body.description !== undefined) entry.stage.description = body.description;
        if (body.status !== undefined) entry.stage.status = body.status;
      }
      return jsonResponse({ stage: entry?.stage });
    }
    if (method === "DELETE" && url.includes("/stages/")) {
      const id = url.split("/stages/")[1] ?? "";
      const idx = data.findIndex((s) => s.stage.id === id);
      if (idx >= 0) data.splice(idx, 1);
      return jsonResponse({ ok: true, id });
    }
    if (method === "POST" && url.includes("/stages/") && url.endsWith("/tasks")) {
      if (hooks?.shouldFailNextTask?.()) {
        throw new TypeError("Network error");
      }
      const stageId = url.split("/stages/")[1]?.split("/")[0] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as { title: string };
      const entry = data.find((s) => s.stage.id === stageId);
      const created = {
        id: `tsk_${Date.now()}`,
        orgId: "org_1",
        stageId,
        title: body.title,
        description: "",
        completed: false,
        position: entry?.tasks.length ?? 0,
        createdAt: 3000,
        updatedAt: 3000,
      };
      entry?.tasks.push(created);
      return jsonResponse({ task: created }, 201);
    }
    if (method === "PUT" && url.includes("/stages/") && url.endsWith("/tasks/reorder")) {
      const stageId = url.split("/stages/")[1]?.split("/")[0] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as { ids: string[] };
      const entry = data.find((s) => s.stage.id === stageId);
      entry?.tasks.sort((a, b) => body.ids.indexOf(a.id) - body.ids.indexOf(b.id));
      return jsonResponse({ tasks: entry?.tasks ?? [] });
    }
    if (method === "POST" && url.includes("/tasks/") && url.endsWith("/move")) {
      const id = url.split("/tasks/")[1]?.split("/")[0] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as { direction: "up" | "down" };
      for (const entry of data) {
        const idx = entry.tasks.findIndex((t) => t.id === id);
        if (idx >= 0) {
          const swapIdx = body.direction === "up" ? idx - 1 : idx + 1;
          const a = entry.tasks[idx];
          const b = entry.tasks[swapIdx];
          if (a && b) {
            entry.tasks[idx] = b;
            entry.tasks[swapIdx] = a;
          }
          return jsonResponse({ tasks: entry.tasks });
        }
      }
      return jsonResponse({ tasks: [] });
    }
    if (method === "PATCH" && url.includes("/tasks/")) {
      const id = url.split("/tasks/")[1] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        title?: string;
        completed?: boolean;
      };
      for (const entry of data) {
        const t = entry.tasks.find((item) => item.id === id);
        if (t) {
          if (body.title !== undefined) t.title = body.title;
          if (body.completed !== undefined) t.completed = body.completed;
          return jsonResponse({ task: t });
        }
      }
      return jsonResponse({ error: "not_found" }, 404);
    }
    if (method === "DELETE" && url.includes("/tasks/")) {
      const id = url.split("/tasks/")[1] ?? "";
      for (const entry of data) {
        const idx = entry.tasks.findIndex((item) => item.id === id);
        if (idx >= 0) entry.tasks.splice(idx, 1);
      }
      return jsonResponse({ ok: true, id });
    }
    return jsonResponse({ error: "unhandled" }, 404);
  }) as unknown as typeof fetch;
}

describe("@agentx/plugin-roadmap UI (TDD)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    const { syncRoadmapAuthScope } = await import("../src/web/queue.ts");
    syncRoadmapAuthScope(null);
  });

  afterEach(async () => {
    rtl.cleanup();
    globalThis.fetch = originalFetch;
    const { syncRoadmapAuthScope } = await import("../src/web/queue.ts");
    syncRoadmapAuthScope(null);
  });

  test("renders empty project guard and registers plugin slot", async () => {
    const { RoadmapView, registerRoadmapWebPlugin } = await import("../src/web/index.ts");
    const slots: string[] = [];
    const dispose = registerRoadmapWebPlugin({
      registerSlot: (slotId, entry) => {
        slots.push(`${slotId}:${entry.id}`);
        return () => {};
      },
    });
    expect(slots).toEqual(["nav.projectViews:roadmap"]);
    dispose();

    const { container } = rtl.render(<RoadmapView token="tok" projectId={null} />);
    expect(container.textContent).toContain("Select a project to view its roadmap.");
  });

  test("supports stage & task CRUD, status toggle, inline rename, and draft recovery", async () => {
    const { RoadmapView } = await import("../src/web/RoadmapView.tsx");
    const data: StageEntry[] = [
      {
        stage: {
          id: "stg_1",
          orgId: "org_1",
          projectId: "prj_1",
          name: "Foundation",
          description: "Base layer",
          status: "active",
          position: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
        tasks: [
          {
            id: "tsk_1",
            orgId: "org_1",
            stageId: "stg_1",
            title: "Setup schema",
            description: "",
            completed: true,
            position: 0,
            createdAt: 1000,
            updatedAt: 1000,
          },
          {
            id: "tsk_2",
            orgId: "org_1",
            stageId: "stg_1",
            title: "Wire routes",
            description: "",
            completed: false,
            position: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      },
    ];

    let failNextTaskPost = false;
    globalThis.fetch = createRoadmapMockFetch(data, {
      shouldFailNextTask: () => {
        if (failNextTaskPost) {
          failNextTaskPost = false;
          return true;
        }
        return false;
      },
    });

    const { getByLabelText, getByTestId, getByText, queryByTestId } = rtl.render(
      <RoadmapView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() => {
      expect(getByTestId("roadmap-summary").textContent).toBe("1 stage(s) · 1/2 tasks completed");
    });

    // Create stage
    rtl.fireEvent.change(getByLabelText("New stage name"), { target: { value: "Polish" } });
    rtl.fireEvent.click(getByText("Add stage"));
    await rtl.waitFor(() => {
      expect(getByTestId("roadmap-summary").textContent).toBe("2 stage(s) · 1/2 tasks completed");
    });

    // Move stage up
    rtl.fireEvent.click(getByLabelText("Move stage Polish up"));
    await rtl.waitFor(() => {
      const names = Array.from(
        document.querySelectorAll('[data-testid^="roadmap-stage-name-"]'),
      ).map((el) => el.textContent);
      expect(names).toEqual(["Polish", "Foundation"]);
    });

    // Toggle task completion
    rtl.fireEvent.click(getByLabelText("Complete Wire routes"));
    await rtl.waitFor(() => {
      expect(getByTestId("roadmap-summary").textContent).toBe("2 stage(s) · 2/2 tasks completed");
    });

    // Task draft recovery on network error
    failNextTaskPost = true;
    const taskInput = getByLabelText("New task for Foundation") as HTMLInputElement;
    rtl.fireEvent.change(taskInput, { target: { value: "Draft Survives" } });
    const foundationScope = getByTestId("roadmap-stage-stg_1");
    const addTaskBtn = Array.from(foundationScope.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Add task",
    );
    expect(addTaskBtn).toBeDefined();
    if (addTaskBtn) rtl.fireEvent.click(addTaskBtn);

    await rtl.waitFor(() => {
      expect(document.querySelector('[data-testid="roadmap-view"] [role="alert"]') !== null).toBe(
        true,
      );
    });
    expect(taskInput.value).toBe("Draft Survives");

    // Inline stage rename, status toggle, task delete, stage delete
    rtl.fireEvent.click(getByLabelText("Rename Polish"));
    rtl.fireEvent.change(getByLabelText("Edit stage Polish"), { target: { value: "Polish v2" } });
    rtl.fireEvent.click(getByText("Save"));
    await rtl.waitFor(() => {
      expect(getByTestId("roadmap-stage-name-stg_2").textContent).toBe("Polish v2");
    });

    rtl.fireEvent.click(getByTestId("roadmap-stage-status-stg_2"));
    await rtl.waitFor(() => {
      expect(getByTestId("roadmap-stage-status-stg_2").textContent).toBe("completed");
    });

    rtl.fireEvent.click(getByLabelText("Delete task Setup schema"));
    await rtl.waitFor(() => {
      expect(queryByTestId("roadmap-task-tsk_1") === null).toBe(true);
    });
    rtl.fireEvent.click(getByLabelText("Delete Polish v2"));
    await rtl.waitFor(() => {
      expect(queryByTestId("roadmap-stage-stg_2") === null).toBe(true);
    });
  });

  test("supports drag-and-drop stage/task reorder, collapse, and stage details dialog", async () => {
    const { RoadmapView } = await import("../src/web/RoadmapView.tsx");
    const data: StageEntry[] = [
      {
        stage: {
          id: "stg_1",
          orgId: "org_1",
          projectId: "prj_1",
          name: "Stage One",
          description: "Base layer",
          status: "active",
          position: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
        tasks: [
          {
            id: "tsk_1",
            orgId: "org_1",
            stageId: "stg_1",
            title: "Task A",
            description: "",
            completed: false,
            position: 0,
            createdAt: 1000,
            updatedAt: 1000,
          },
          {
            id: "tsk_2",
            orgId: "org_1",
            stageId: "stg_1",
            title: "Task B",
            description: "",
            completed: false,
            position: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      },
      {
        stage: {
          id: "stg_2",
          orgId: "org_1",
          projectId: "prj_1",
          name: "Stage Two",
          description: "",
          status: "active",
          position: 1,
          createdAt: 1000,
          updatedAt: 1000,
        },
        tasks: [],
      },
    ];

    globalThis.fetch = createRoadmapMockFetch(data);
    const order = (prefix: string) =>
      Array.from(
        document.querySelectorAll<HTMLElement>(`[data-testid^="roadmap-${prefix}"]`),
        (entry) => entry.dataset.testid?.split("-").at(-1),
      );
    const stages = () => order("stage-stg_");
    const tasks = () => order("task-tsk_");

    const { getByLabelText, getByTestId, getByText, queryByTestId } = rtl.render(
      <RoadmapView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() => {
      expect(getByTestId("roadmap-stage-stg_2")).toBeDefined();
    });

    // Drag and drop stage reorder
    const card2 = getByTestId("roadmap-stage-stg_2");
    const card1 = getByTestId("roadmap-stage-stg_1");
    rtl.fireEvent.dragStart(card2, { dataTransfer: { setData: () => {}, effectAllowed: "move" } });
    expect(rtl.fireEvent.dragOver(card1)).toBe(false);
    rtl.fireEvent.drop(card1);
    await rtl.waitFor(() => {
      expect(stages()).toEqual(["stg_2", "stg_1"]);
    });

    // Drag and drop task reorder
    const tsk1 = getByTestId("roadmap-task-tsk_1");
    const tsk2 = getByTestId("roadmap-task-tsk_2");
    rtl.fireEvent.dragStart(tsk2, { dataTransfer: { setData: () => {}, effectAllowed: "move" } });
    expect(rtl.fireEvent.dragOver(tsk1)).toBe(false);
    rtl.fireEvent.drop(tsk1);
    await rtl.waitFor(() => {
      expect(tasks()).toEqual(["tsk_2", "tsk_1"]);
    });

    // Stage details dialog edit
    rtl.fireEvent.click(getByLabelText("Stage details for Stage One"));
    expect(getByTestId("roadmap-stage-dialog")).toBeDefined();
    rtl.fireEvent.change(getByLabelText("Stage name"), { target: { value: "Stage One Plus" } });
    rtl.fireEvent.change(getByLabelText("Stage description"), {
      target: { value: "Updated description" },
    });
    rtl.fireEvent.change(getByLabelText("Stage status"), { target: { value: "completed" } });
    rtl.fireEvent.click(getByText("Save stage"));
    await rtl.waitFor(() => {
      expect(queryByTestId("roadmap-stage-dialog") === null).toBe(true);
    });

    await rtl.waitFor(() => {
      expect(getByTestId("roadmap-stage-name-stg_1").textContent).toBe("Stage One Plus");
      expect(getByTestId("roadmap-stage-stg_1").textContent).toContain("Updated description");
      expect(getByTestId("roadmap-stage-status-stg_1").textContent).toBe("completed");
    });

    // Dragging B above A already put A last. Move up before moving down.
    rtl.fireEvent.click(getByLabelText("Move stage Stage Two down"));
    await rtl.waitFor(() => expect(stages()).toEqual(["stg_1", "stg_2"]));
    rtl.fireEvent.click(getByLabelText("Move task Task A up"));
    await rtl.waitFor(() => expect(tasks()).toEqual(["tsk_1", "tsk_2"]));
    rtl.fireEvent.click(getByLabelText("Move task Task A down"));
    await rtl.waitFor(() => expect(tasks()).toEqual(["tsk_2", "tsk_1"]));
    rtl.fireEvent.click(getByLabelText("Rename task Task A"));
    rtl.fireEvent.change(getByLabelText("Edit task Task A"), { target: { value: "Task A2" } });
    rtl.fireEvent.click(getByText("Save"));
    await rtl.waitFor(() => {
      expect(getByTestId("roadmap-task-tsk_1").textContent).toContain("Task A2");
    });
    // Cancel inline task edit
    rtl.fireEvent.click(getByLabelText("Rename task Task A2"));
    rtl.fireEvent.click(getByText("Cancel"));
    expect(rtl.within(document.body).queryByLabelText("Edit task Task A2")).toBeNull();
    expect(getByText("Task A2")).toBeTruthy();

    // Open & dismiss stage dialog via Escape
    rtl.fireEvent.click(getByLabelText("Stage details for Stage Two"));
    rtl.fireEvent.keyDown(getByTestId("roadmap-stage-dialog"), { key: "Escape" });
    expect(queryByTestId("roadmap-stage-dialog") === null).toBe(true);

    // Collapse & expand
    rtl.fireEvent.click(getByLabelText("Collapse Stage Two"));
    expect(getByLabelText("Expand Stage Two")).toBeDefined();
  });

  test("covers controller HTTP/network error handling, refresh failure split alert, and cross-mount settlement", async () => {
    const { RoadmapView } = await import("../src/web/RoadmapView.tsx");
    const data: StageEntry[] = [
      {
        stage: {
          id: "stg_1",
          orgId: "org_1",
          projectId: "prj_1",
          name: "Stage Alpha",
          description: "",
          status: "active",
          position: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
        tasks: [],
      },
    ];

    let getMode: "ok" | "500" | "throw" = "500";
    let postMode: "ok" | "400" | "fail-refresh-500" | "fail-refresh-throw" = "ok";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.endsWith("/projects/prj_1")) {
        if (getMode === "500") return jsonResponse({ error: "err" }, 500);
        if (getMode === "throw") throw new TypeError("GET net fail");
        return jsonResponse({ projectId: "prj_1", stages: structuredClone(data) });
      }
      if (method === "POST" && url.endsWith("/projects/prj_1/stages")) {
        if (postMode === "400") return jsonResponse({ error: "bad" }, 400);
        const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
        const created: StageEntry = {
          stage: {
            id: `stg_${data.length + 1}`,
            orgId: "org_1",
            projectId: "prj_1",
            name: body.name,
            description: "",
            status: "active",
            position: data.length,
            createdAt: 2000,
            updatedAt: 2000,
          },
          tasks: [],
        };
        data.push(created);
        if (postMode === "fail-refresh-500") {
          getMode = "500";
        } else if (postMode === "fail-refresh-throw") {
          getMode = "throw";
        }
        return jsonResponse({ stage: created.stage }, 201);
      }
      return jsonResponse({ error: "unhandled" }, 404);
    }) as unknown as typeof fetch;

    // 1) Initial GET 500
    const view500 = rtl.render(<RoadmapView token="tok_1" projectId="prj_1" />);
    await rtl.waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        "Failed to load roadmap (500)",
      );
    });
    view500.unmount();

    // 2) Initial GET network throw
    getMode = "throw";
    const viewThrow = rtl.render(<RoadmapView token="tok_1" projectId="prj_1" />);
    await rtl.waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toContain("GET net fail");
    });
    viewThrow.unmount();

    // 3) Dual mounts: HTTP 400 mutation error + split refresh-failed HTTP 500 & network throw + cross-mount sync
    getMode = "ok";
    const viewA = rtl.render(<RoadmapView token="tok_1" projectId="prj_1" />);
    const viewB = rtl.render(<RoadmapView token="tok_1" projectId="prj_1" />);
    await rtl.waitFor(() => {
      expect(viewA.getAllByTestId("roadmap-stage-name-stg_1")[0]?.textContent).toBe("Stage Alpha");
    });

    const first = rtl.within(viewA.container);
    const second = rtl.within(viewB.container);
    const inputA = first.getByLabelText("New stage name");
    const submitA = first.getByText("Add stage");
    postMode = "400";
    rtl.fireEvent.change(inputA, { target: { value: "Bad Stage" } });
    rtl.fireEvent.click(submitA);
    await rtl.waitFor(() =>
      expect(first.getByRole("alert").textContent).toContain("Create stage failed (400)"),
    );
    expect(data).toHaveLength(1);

    postMode = "fail-refresh-500";
    rtl.fireEvent.change(inputA, { target: { value: "Split 500" } });
    rtl.fireEvent.click(submitA);
    await rtl.waitFor(() =>
      expect(first.getByRole("alert").textContent).toContain(
        "refreshing the roadmap failed (HTTP 500)",
      ),
    );
    expect(data.at(-1)?.stage.name).toBe("Split 500");

    getMode = "ok";
    postMode = "fail-refresh-throw";
    rtl.fireEvent.change(inputA, { target: { value: "Split Throw" } });
    rtl.fireEvent.click(submitA);
    await rtl.waitFor(() =>
      expect(first.getByRole("alert").textContent).toContain(
        "refreshing the roadmap failed (GET net fail)",
      ),
    );
    expect(data.at(-1)?.stage.name).toBe("Split Throw");

    getMode = "ok";
    postMode = "ok";
    rtl.fireEvent.change(inputA, { target: { value: "Recovered" } });
    rtl.fireEvent.click(submitA);
    await rtl.waitFor(() => expect(second.getByText("Recovered")).toBeTruthy());

    viewB.unmount();
    viewA.unmount();
  });
});
