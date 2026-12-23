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

describe("@agentx/plugin-scheduled-tasks UI (TDD)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    const { syncScheduleAuthScope } = await import("../src/web/queue.ts");
    syncScheduleAuthScope(null);
  });

  afterEach(async () => {
    rtl.cleanup();
    globalThis.fetch = originalFetch;
    const { syncScheduleAuthScope } = await import("../src/web/queue.ts");
    syncScheduleAuthScope(null);
    const webCore = await import("@agentx/web-core");
    webCore.useNavStore.getState().reset();
  });

  test("renders empty project guard and registers plugin slot", async () => {
    const { ScheduledTasksView, registerScheduledTasksWebPlugin } = await import(
      "../src/web/index.ts"
    );
    const slots: string[] = [];
    const dispose = registerScheduledTasksWebPlugin({
      registerSlot: (slotId, entry) => {
        slots.push(`${slotId}:${entry.id}`);
        return () => {};
      },
    });
    expect(slots).toEqual(["nav.projectViews:scheduled-tasks"]);
    dispose();

    const { container } = rtl.render(<ScheduledTasksView token="tok" projectId={null} />);
    expect(container.textContent).toContain("Select a project to view scheduled tasks.");
  });

  test("supports creating tasks with cron presets, switches, all 3 kinds, editing, run-now history & output modal, pause, and delete", async () => {
    const { ScheduledTasksView } = await import("../src/web/ScheduledTasksView.tsx");
    type Task = {
      id: string;
      orgId: string;
      projectId: string;
      name: string;
      kind: "agent_prompt" | "forum_post" | "shell_command";
      enabled: boolean;
      schedule: string;
      timezone: string;
      conversationType: "channel" | "thread" | null;
      conversationId: string | null;
      agentId: string | null;
      workspaceId: string | null;
      prompt: string;
      command: string;
      postTitle: string;
      freshContext: boolean;
      notify: boolean;
      timeoutSeconds: number;
      createdBy: string;
      lastRunId: string | null;
      lastRunStatus: "running" | "completed" | "failed" | "skipped" | null;
      lastRunAt: number | null;
      lastFinishedAt: number | null;
      nextRunAt: number | null;
      createdAt: number;
      updatedAt: number;
    };
    type Run = {
      id: string;
      taskId: string;
      orgId: string;
      projectId: string;
      kind: "agent_prompt" | "forum_post" | "shell_command";
      trigger: "scheduled" | "manual";
      scheduledFor: number | null;
      startedAt: number;
      finishedAt: number | null;
      status: "running" | "completed" | "failed" | "skipped";
      error: string;
      exitCode: number | null;
      stdout: string;
      stderr: string;
      outputTruncated: boolean;
      messageId: string | null;
      threadId: string | null;
    };

    const tasks: Task[] = [];
    const runsByTask = new Map<string, Run[]>();
    const createdBodies: Array<Record<string, unknown>> = [];
    const edits = new Map<string, Partial<Task>>();
    const historyRequests: string[] = [];
    // biome-ignore lint/suspicious/noTemplateCurlyInString: scheduler placeholder
    const postTitle = "Digest ${datetime}";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.endsWith("/projects/prj_1/targets")) {
        return jsonResponse({
          channels: [
            { id: "ch_txt", name: "general", type: "text" },
            { id: "ch_other", name: "announcements", type: "forum" },
            { id: "ch_frm", name: "updates", type: "forum" },
          ],
          workspaces: [
            { id: "ws_1", name: "Main", path: "/repo" },
            { id: "ws_2", name: "Other", path: "/other" },
          ],
          agents: [
            { id: "agt_1", name: "Coder", handle: "coder", kind: "claude" },
            { id: "agt_2", name: "Reviewer", handle: "review", kind: "codex" },
          ],
          canManageShellTasks: true,
          shellEnabled: true,
        });
      }
      if (method === "GET" && url.endsWith("/projects/prj_1/tasks")) {
        return jsonResponse({ projectId: "prj_1", tasks: structuredClone(tasks) });
      }
      if (method === "POST" && url.endsWith("/projects/prj_1/tasks")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        createdBodies.push(body);
        const created: Task = {
          id: `tsk_${tasks.length + 1}`,
          orgId: "org_1",
          projectId: "prj_1",
          name: String(body.name ?? ""),
          kind: (body.kind as Task["kind"]) ?? "agent_prompt",
          enabled: body.enabled !== false,
          schedule: String(body.schedule ?? "0 9 * * *"),
          timezone: String(body.timezone ?? "UTC"),
          conversationType: (body.conversationType as "channel" | null) ?? null,
          conversationId: (body.conversationId as string | null) ?? null,
          agentId: (body.agentId as string | null) ?? null,
          workspaceId: (body.workspaceId as string | null) ?? null,
          prompt: String(body.prompt ?? ""),
          command: String(body.command ?? ""),
          postTitle: String(body.postTitle ?? ""),
          freshContext: Boolean(body.freshContext),
          notify: body.notify !== false,
          timeoutSeconds: 600,
          createdBy: "usr_1",
          lastRunId: null,
          lastRunStatus: null,
          lastRunAt: null,
          lastFinishedAt: null,
          nextRunAt: Date.now() + 60_000,
          createdAt: 1000,
          updatedAt: 1000,
        };
        tasks.push(created);
        return jsonResponse({ task: created }, 201);
      }
      if (method === "PATCH" && url.includes("/tasks/")) {
        const id = url.split("/tasks/")[1] ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Partial<Task>;
        const target = tasks.find((t) => t.id === id);
        edits.set(id, body);
        if (target) Object.assign(target, body);
        return jsonResponse({ task: target });
      }
      if (method === "POST" && url.includes("/tasks/") && url.endsWith("/run")) {
        const id = url.split("/tasks/")[1]?.split("/")[0] ?? "";
        const target = tasks.find((t) => t.id === id);
        const run: Run = {
          id: `run_${Date.now()}`,
          taskId: id,
          orgId: "org_1",
          projectId: "prj_1",
          kind: target?.kind ?? "shell_command",
          trigger: "manual",
          scheduledFor: null,
          startedAt: 2000,
          finishedAt: 2500,
          status: "completed",
          error: "",
          exitCode: 0,
          stdout: "SCHED_UI_OUTPUT_OK",
          stderr: "warn: minor",
          outputTruncated: false,
          messageId: null,
          threadId: null,
        };
        if (target) {
          target.lastRunId = run.id;
          target.lastRunStatus = "completed";
        }
        const existing = runsByTask.get(id) ?? [];
        runsByTask.set(id, [run, ...existing]);
        return jsonResponse({ run });
      }
      if (method === "GET" && url.includes("/tasks/") && url.includes("/runs")) {
        const id = url.split("/tasks/")[1]?.split("/")[0] ?? "";
        historyRequests.push(id);
        return jsonResponse({ runs: runsByTask.get(id) ?? [] });
      }
      if (method === "DELETE" && url.includes("/tasks/")) {
        const id = url.split("/tasks/")[1] ?? "";
        const idx = tasks.findIndex((t) => t.id === id);
        if (idx >= 0) tasks.splice(idx, 1);
        return jsonResponse({ ok: true, id });
      }
      return jsonResponse({ error: "unhandled" }, 404);
    }) as unknown as typeof fetch;

    const { getByLabelText, getByRole, getByTestId, queryByTestId } = rtl.render(
      <ScheduledTasksView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() => {
      expect(getByTestId("schedules-summary").textContent).toBe("0 task(s) · 0 enabled");
    });

    // Cron preset fills cron schedule, Fresh Context + Notify switches toggle cleanly
    rtl.fireEvent.click(getByRole("button", { name: "Every hour" }));
    expect((getByLabelText("Cron schedule") as HTMLInputElement).value).toBe("0 * * * *");

    rtl.fireEvent.change(getByLabelText("Task name"), { target: { value: "Agent Summary" } });
    rtl.fireEvent.change(getByLabelText("Task prompt"), { target: { value: "Summarize PRs" } });
    rtl.fireEvent.click(getByLabelText("Fresh context"));
    rtl.fireEvent.click(getByLabelText("Notify on completion"));
    rtl.fireEvent.click(getByRole("button", { name: "Add schedule" }));

    await rtl.waitFor(() => {
      expect(getByTestId("schedules-summary").textContent).toBe("1 task(s) · 1 enabled");
    });
    expect(createdBodies[0]).toMatchObject({
      name: "Agent Summary",
      prompt: "Summarize PRs",
      kind: "agent_prompt",
      schedule: "0 * * * *",
      freshContext: true,
      notify: false,
    });

    // Create forum_post task with agent & workspace
    rtl.fireEvent.change(getByLabelText("Task kind"), { target: { value: "forum_post" } });
    rtl.fireEvent.change(getByLabelText("Target channel"), { target: { value: "ch_frm" } });
    rtl.fireEvent.change(getByLabelText("Target agent"), { target: { value: "agt_1" } });
    rtl.fireEvent.change(getByLabelText("Workspace"), { target: { value: "ws_1" } });
    rtl.fireEvent.change(getByLabelText("Task name"), { target: { value: "Weekly Digest" } });
    rtl.fireEvent.change(getByLabelText("Post title template"), {
      target: { value: postTitle },
    });
    rtl.fireEvent.change(getByLabelText("Task prompt"), { target: { value: "Post digest" } });
    rtl.fireEvent.click(getByRole("button", { name: "Add schedule" }));
    await rtl.waitFor(() => {
      expect(getByTestId("schedules-summary").textContent).toBe("2 task(s) · 2 enabled");
    });

    expect(createdBodies[1]).toMatchObject({
      kind: "forum_post",
      conversationType: "channel",
      conversationId: "ch_frm",
      agentId: "agt_1",
      workspaceId: "ws_1",
      postTitle,
      prompt: "Post digest",
    });

    // Edit forum_post task via ScheduleEditDialog
    rtl.fireEvent.click(getByRole("button", { name: "Edit Weekly Digest" }));
    rtl.fireEvent.change(getByLabelText("Edit cron schedule"), { target: { value: "0 10 * * *" } });
    rtl.fireEvent.change(getByLabelText("Edit timezone"), { target: { value: "Asia/Tokyo" } });
    rtl.fireEvent.change(getByLabelText("Edit target channel"), { target: { value: "ch_other" } });
    rtl.fireEvent.change(getByLabelText("Edit target agent"), { target: { value: "agt_2" } });
    rtl.fireEvent.change(getByLabelText("Edit workspace"), { target: { value: "ws_2" } });
    rtl.fireEvent.change(getByLabelText("Edit post title template"), {
      target: { value: "Weekly" },
    });
    rtl.fireEvent.change(getByLabelText("Edit task prompt"), { target: { value: "Updated" } });
    rtl.fireEvent.click(getByRole("button", { name: "Save schedule" }));
    await rtl.waitFor(() => {
      expect(queryByTestId("schedule-edit-dialog") === null).toBe(true);
    });

    await rtl.waitFor(() =>
      expect(edits.get("tsk_2")).toMatchObject({
        schedule: "0 10 * * *",
        timezone: "Asia/Tokyo",
        conversationId: "ch_other",
        agentId: "agt_2",
        workspaceId: "ws_2",
        postTitle: "Weekly",
        prompt: "Updated",
      }),
    );

    // Create shell_command task
    rtl.fireEvent.change(getByLabelText("Task kind"), { target: { value: "shell_command" } });
    rtl.fireEvent.change(getByLabelText("Task name"), { target: { value: "Health Check" } });
    rtl.fireEvent.change(getByLabelText("Timezone"), { target: { value: "America/New_York" } });
    rtl.fireEvent.change(getByLabelText("Shell command"), { target: { value: "echo ok" } });
    rtl.fireEvent.click(getByRole("button", { name: "Add schedule" }));
    await rtl.waitFor(() => {
      expect(getByTestId("schedules-summary").textContent).toBe("3 task(s) · 3 enabled");
    });

    expect(createdBodies[2]).toMatchObject({
      kind: "shell_command",
      timezone: "America/New_York",
      command: "echo ok",
    });

    // Edit shell_command modal
    rtl.fireEvent.click(getByRole("button", { name: "Edit Health Check" }));
    expect(getByTestId("schedule-edit-dialog")).toBeDefined();
    rtl.fireEvent.change(getByLabelText("Edit task name"), {
      target: { value: "Health Check v2" },
    });
    rtl.fireEvent.change(getByLabelText("Edit shell command"), {
      target: { value: "echo ok2" },
    });
    rtl.fireEvent.click(getByRole("button", { name: "Every 15m" }));
    rtl.fireEvent.click(getByRole("button", { name: "Save schedule" }));
    await rtl.waitFor(() => {
      expect(queryByTestId("schedule-edit-dialog") === null).toBe(true);
      expect(getByTestId("schedule-task-name-tsk_3").textContent).toBe("Health Check v2");
    });

    expect(edits.get("tsk_3")).toMatchObject({ command: "echo ok2", schedule: "*/15 * * * *" });

    // Run now & view history + refresh runs + output modal + close history
    rtl.fireEvent.click(getByRole("button", { name: "Run Health Check v2 now" }));
    await rtl.waitFor(() => {
      expect(getByTestId("schedule-history-tsk_3").textContent).toContain("SCHED_UI_OUTPUT_OK");
    });
    const beforeRefresh = historyRequests.length;
    rtl.fireEvent.click(getByRole("button", { name: "Refresh runs" }));
    await rtl.waitFor(() => expect(historyRequests.slice(beforeRefresh)).toEqual(["tsk_3"]));
    rtl.fireEvent.click(getByRole("button", { name: "View output" }));
    expect(getByTestId("schedule-run-detail-dialog").textContent).toContain("SCHED_UI_OUTPUT_OK");
    expect(getByTestId("schedule-run-detail-dialog").textContent).toContain("warn: minor");
    rtl.fireEvent.click(getByRole("button", { name: "Close output" }));
    expect(queryByTestId("schedule-run-detail-dialog") === null).toBe(true);
    rtl.fireEvent.click(getByRole("button", { name: "View output" }));
    rtl.fireEvent.keyDown(getByTestId("schedule-run-detail-dialog"), { key: "Escape" });
    expect(queryByTestId("schedule-run-detail-dialog") === null).toBe(true);
    rtl.fireEvent.click(getByRole("button", { name: "Close history" }));
    expect(queryByTestId("schedule-history-tsk_3") === null).toBe(true);

    // Open history explicitly via History button
    rtl.fireEvent.click(getByRole("button", { name: "History for Health Check v2" }));
    await rtl.waitFor(() => {
      expect(getByTestId("schedule-history-tsk_3").textContent).toContain("SCHED_UI_OUTPUT_OK");
    });

    // Dismiss edit modal via Escape & toggle switches inside dialog
    rtl.fireEvent.click(getByRole("button", { name: "Edit Health Check v2" }));
    const editDialog = getByTestId("schedule-edit-dialog");
    const switches = rtl.within(editDialog).getAllByRole("switch");
    for (const sw of switches) {
      const checked = sw.getAttribute("aria-checked");
      rtl.fireEvent.click(sw);
      expect(sw.getAttribute("aria-checked")).toBe(checked === "true" ? "false" : "true");
    }
    rtl.fireEvent.keyDown(editDialog, { key: "Escape" });
    expect(queryByTestId("schedule-edit-dialog") === null).toBe(true);

    // Pause, re-enable & delete
    rtl.fireEvent.click(getByRole("button", { name: "Toggle Health Check v2" }));
    await rtl.waitFor(() => {
      expect(getByTestId("schedules-summary").textContent).toBe("3 task(s) · 2 enabled");
    });
    rtl.fireEvent.click(getByRole("button", { name: "Toggle Health Check v2" }));
    await rtl.waitFor(() => {
      expect(getByTestId("schedules-summary").textContent).toBe("3 task(s) · 3 enabled");
    });

    rtl.fireEvent.click(getByRole("button", { name: "Delete Health Check v2" }));
    await rtl.waitFor(() => {
      expect(getByTestId("schedules-summary").textContent).toBe("2 task(s) · 2 enabled");
    });
  }, 15_000);

  test("covers controller error handling, refresh-fail split alert, cross-mount sync, and active run polling", async () => {
    const { ScheduledTasksView } = await import("../src/web/ScheduledTasksView.tsx");
    let getMode: "ok" | "500" | "throw" = "500";
    let postMode: "ok" | "400" | "throw" | "fail-refresh-500" | "fail-refresh-throw" = "ok";
    let runPollCount = 0;

    const taskList = [
      {
        id: "tsk_1",
        orgId: "org_1",
        projectId: "prj_1",
        name: "Poll Job",
        kind: "agent_prompt" as const,
        enabled: true,
        schedule: "0 9 * * *",
        timezone: "UTC",
        conversationType: "channel" as const,
        conversationId: "ch_txt",
        agentId: null,
        workspaceId: null,
        prompt: "ping",
        command: "",
        postTitle: "",
        freshContext: false,
        notify: true,
        timeoutSeconds: 600,
        createdBy: "usr_1",
        lastRunId: null,
        lastRunStatus: null,
        lastRunAt: null,
        lastFinishedAt: null,
        nextRunAt: null,
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "GET" && url.endsWith("/projects/prj_1/targets")) {
        return jsonResponse({
          channels: [{ id: "ch_txt", name: "general", type: "text" }],
          workspaces: [],
          agents: [],
          canManageShellTasks: false,
          shellEnabled: false,
        });
      }
      if (method === "GET" && url.endsWith("/projects/prj_1/tasks")) {
        if (getMode === "500") return jsonResponse({ error: "err" }, 500);
        if (getMode === "throw") throw new TypeError("Tasks fetch down");
        return jsonResponse({ projectId: "prj_1", tasks: structuredClone(taskList) });
      }
      if (method === "POST" && url.endsWith("/projects/prj_1/tasks")) {
        if (postMode === "400") return jsonResponse({ error: "bad" }, 400);
        if (postMode === "throw") throw new TypeError("POST net fail");
        if (postMode === "fail-refresh-500") getMode = "500";
        if (postMode === "fail-refresh-throw") getMode = "throw";
        return jsonResponse({ task: taskList[0] }, 201);
      }
      if (method === "GET" && url.includes("/tasks/tsk_1/runs")) {
        runPollCount += 1;
        if (runPollCount === 1) {
          return jsonResponse({
            runs: [
              {
                id: "run_1",
                taskId: "tsk_1",
                orgId: "org_1",
                projectId: "prj_1",
                kind: "agent_prompt",
                trigger: "manual",
                scheduledFor: null,
                startedAt: 2000,
                finishedAt: null,
                status: "running",
                error: "",
                exitCode: null,
                stdout: "",
                stderr: "",
                outputTruncated: false,
                messageId: null,
                threadId: null,
              },
            ],
          });
        }
        return jsonResponse({
          runs: [
            {
              id: "run_1",
              taskId: "tsk_1",
              orgId: "org_1",
              projectId: "prj_1",
              kind: "agent_prompt",
              trigger: "manual",
              scheduledFor: null,
              startedAt: 2000,
              finishedAt: 2400,
              status: "completed",
              error: "",
              exitCode: 0,
              stdout: "POLL_COMPLETE",
              stderr: "",
              outputTruncated: false,
              messageId: null,
              threadId: null,
            },
          ],
        });
      }
      return jsonResponse({ error: "unhandled" }, 404);
    }) as unknown as typeof fetch;

    // 1) Initial 500 error
    const err500 = rtl.render(<ScheduledTasksView token="tok_1" projectId="prj_1" />);
    await rtl.waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        "Failed to load scheduled tasks (500)",
      );
    });
    err500.unmount();

    // 2) Initial network error
    getMode = "throw";
    const errThrow = rtl.render(<ScheduledTasksView token="tok_1" projectId="prj_1" />);
    await rtl.waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toContain("Tasks fetch down");
    });
    errThrow.unmount();

    // 3) Dual mounts + mutation errors + refresh fail + active run polling
    getMode = "ok";
    const viewA = rtl.render(<ScheduledTasksView token="tok_1" projectId="prj_1" />);
    const viewB = rtl.render(<ScheduledTasksView token="tok_1" projectId="prj_1" />);
    await rtl.waitFor(() => {
      expect(viewA.getAllByTestId("schedule-task-name-tsk_1")[0]?.textContent).toBe("Poll Job");
    });

    const first = rtl.within(viewA.container);
    const nameInput = first.getByLabelText("Task name");
    const promptInput = first.getByLabelText("Task prompt");
    const submitBtn = first.getByRole("button", { name: "Add schedule" });
    postMode = "throw";
    rtl.fireEvent.change(nameInput, { target: { value: "Recover Name" } });
    rtl.fireEvent.change(promptInput, { target: { value: "Recover Prompt" } });
    rtl.fireEvent.click(submitBtn);
    await rtl.waitFor(() => {
      expect(first.getByRole("alert").textContent).toContain("POST net fail");
    });
    expect(nameInput).toHaveProperty("value", "Recover Name");
    expect(promptInput).toHaveProperty("value", "Recover Prompt");

    postMode = "400";
    rtl.fireEvent.click(submitBtn);
    await rtl.waitFor(() => {
      expect(first.getByRole("alert").textContent).toContain("Create scheduled task failed (400)");
    });

    postMode = "fail-refresh-500";
    rtl.fireEvent.click(submitBtn);
    await rtl.waitFor(() => {
      expect(first.getByRole("alert").textContent).toContain(
        "refreshing scheduled tasks failed (HTTP 500)",
      );
    });

    getMode = "ok";
    postMode = "fail-refresh-throw";
    rtl.fireEvent.change(nameInput, { target: { value: "Split Throw" } });
    rtl.fireEvent.click(submitBtn);
    await rtl.waitFor(() => {
      expect(first.getByRole("alert").textContent).toContain(
        "refreshing scheduled tasks failed (Tasks fetch down)",
      );
    });

    // Active run polling must reach the completed response.
    getMode = "ok";
    rtl.fireEvent.click(first.getByRole("button", { name: "History for Poll Job" }));
    await rtl.waitFor(() => {
      expect(first.getByTestId("schedule-history-tsk_1").textContent).toContain("POLL_COMPLETE");
    });

    viewB.unmount();
    viewA.unmount();
  });

  test("supports D-52 timeoutSeconds, enabled toggle, thread target selector, and history Open post / Open channel jump buttons", async () => {
    const webCore = await import("@agentx/web-core");
    webCore.useNavStore.getState().reset();
    const { ScheduledTasksView } = await import("../src/web/index.ts");

    const postPayloads: Array<Record<string, unknown>> = [];
    const patchPayloads: Array<Record<string, unknown>> = [];
    let taskList = [
      {
        id: "tsk_ch",
        orgId: "org_1",
        projectId: "prj_1",
        name: "Channel Summary",
        kind: "agent_prompt",
        enabled: true,
        schedule: "0 9 * * *",
        timezone: "UTC",
        conversationType: "channel",
        conversationId: "ch_general",
        agentId: "ag_1",
        workspaceId: "ws_1",
        prompt: "Summarize",
        command: "",
        postTitle: "",
        freshContext: true,
        notify: true,
        timeoutSeconds: 600,
        lastRunAt: null,
        lastRunStatus: null,
        nextRunAt: Date.now() + 60_000,
        runningCount: 0,
        createdBy: "usr_1",
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr, "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname.endsWith("/targets")) {
        return jsonResponse({
          channels: [
            { id: "ch_general", name: "general", type: "text" },
            { id: "ch_forum", name: "ideas", type: "forum" },
          ],
          agents: [{ id: "ag_1", handle: "helper", name: "Helper" }],
          workspaces: [{ id: "ws_1", name: "Main WS" }],
        });
      }
      if (url.pathname === "/api/core/channels/ch_forum/threads") {
        return jsonResponse([
          {
            id: "thr_99",
            orgId: "org_1",
            projectId: "prj_1",
            channelId: "ch_forum",
            title: "Daily Ideas",
            createdBy: "usr_1",
            archivedAt: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      }
      if (url.pathname.endsWith("/tasks") && method === "GET") {
        return jsonResponse({ tasks: taskList });
      }
      if (url.pathname.endsWith("/tasks") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postPayloads.push(body);
        const template = taskList[0];
        if (!template) throw new Error("expected seed task");
        const created = {
          ...template,
          id: "tsk_thr",
          name: String(body.name),
          enabled: Boolean(body.enabled),
          conversationType: String(body.conversationType ?? "thread"),
          conversationId: String(body.conversationId ?? "thr_99"),
          timeoutSeconds: Number(body.timeoutSeconds ?? 120),
          kind: "agent_prompt",
        };
        taskList = [...taskList, created];
        return jsonResponse({ task: created }, 201);
      }
      if (url.pathname.endsWith("/tasks/tsk_ch") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchPayloads.push(body);
        taskList = taskList.map((t) =>
          t.id === "tsk_ch"
            ? {
                ...t,
                enabled: Boolean(body.enabled ?? t.enabled),
                timeoutSeconds: Number(body.timeoutSeconds ?? t.timeoutSeconds),
                conversationType: String(body.conversationType ?? t.conversationType),
                conversationId: String(body.conversationId ?? t.conversationId),
              }
            : t,
        );
        return jsonResponse({ task: taskList[0] });
      }
      if (url.pathname.endsWith("/tasks/tsk_ch/runs")) {
        return jsonResponse({
          runs: [
            {
              id: "run_ch",
              taskId: "tsk_ch",
              orgId: "org_1",
              projectId: "prj_1",
              status: "completed",
              trigger: "manual",
              startedAt: 1000,
              finishedAt: 2000,
              output: "OK",
              error: null,
              messageId: "msg_1",
              threadId: null,
            },
          ],
        });
      }
      if (url.pathname.endsWith("/tasks/tsk_thr/runs")) {
        return jsonResponse({
          runs: [
            {
              id: "run_thr",
              taskId: "tsk_thr",
              orgId: "org_1",
              projectId: "prj_1",
              status: "completed",
              trigger: "manual",
              startedAt: 1000,
              finishedAt: 2000,
              output: "THREAD_OK",
              error: null,
              messageId: "msg_2",
              threadId: "thr_99",
            },
          ],
        });
      }
      return jsonResponse({ error: "unhandled" }, 404);
    }) as unknown as typeof fetch;

    const view = rtl.render(<ScheduledTasksView token="tok_1" projectId="prj_1" />);
    await rtl.waitFor(() => {
      expect(view.getByTestId("schedule-task-name-tsk_ch")).toBeDefined();
    });

    // Wait for forum threads to populate the thread target selector
    rtl.fireEvent.change(view.getByLabelText("Target type"), { target: { value: "thread" } });
    await rtl.waitFor(() => {
      const select = view.getByLabelText("Target post");
      expect(select.tagName).toBe("SELECT");
      expect(select.textContent).toContain("Daily Ideas");
    });

    rtl.fireEvent.change(view.getByLabelText("Task name"), { target: { value: "Thread Bot" } });
    rtl.fireEvent.change(view.getByLabelText("Task prompt"), { target: { value: "Check post" } });
    rtl.fireEvent.click(view.getByRole("switch", { name: "Enabled" }));
    rtl.fireEvent.change(view.getByLabelText("Timeout seconds"), { target: { value: "120" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Add schedule" }));

    await rtl.waitFor(() => expect(postPayloads).toHaveLength(1));
    expect(postPayloads[0]).toMatchObject({
      name: "Thread Bot",
      prompt: "Check post",
      enabled: false,
      conversationType: "thread",
      conversationId: "thr_99",
      timeoutSeconds: 120,
    });
    await rtl.waitFor(() => {
      expect(view.getByTestId("schedule-task-name-tsk_thr")).toBeDefined();
    });

    // Open history on channel task -> click "Open channel"
    rtl.fireEvent.click(view.getByRole("button", { name: "History for Channel Summary" }));
    const openChBtn = await rtl.waitFor(() => view.getByRole("button", { name: "Open channel" }));
    rtl.fireEvent.click(openChBtn);
    expect(webCore.useNavStore.getState().channelId).toBe("ch_general");

    // Open history on thread task -> click "Open post"
    rtl.fireEvent.click(view.getByRole("button", { name: "History for Thread Bot" }));
    const openPostBtn = await rtl.waitFor(() => view.getByRole("button", { name: "Open post" }));
    rtl.fireEvent.click(openPostBtn);
    expect(webCore.useNavStore.getState().channelId).toBe("ch_forum");
    expect(webCore.useNavStore.getState().threadId).toBe("thr_99");

    // Edit channel task: change enabled, timeoutSeconds, and conversationType -> thread
    rtl.fireEvent.click(view.getByRole("button", { name: "Edit Channel Summary" }));
    await rtl.waitFor(() => expect(view.getByTestId("schedule-edit-dialog")).toBeDefined());
    rtl.fireEvent.click(view.getByRole("switch", { name: "Edit enabled" }));
    rtl.fireEvent.change(view.getByLabelText("Edit timeout seconds"), { target: { value: "900" } });
    rtl.fireEvent.change(view.getByLabelText("Edit target type"), { target: { value: "thread" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Save schedule" }));

    await rtl.waitFor(() => expect(patchPayloads).toHaveLength(1));
    expect(patchPayloads[0]).toMatchObject({
      enabled: false,
      timeoutSeconds: 900,
      conversationType: "thread",
      conversationId: "thr_99",
    });

    view.unmount();
  });
});
