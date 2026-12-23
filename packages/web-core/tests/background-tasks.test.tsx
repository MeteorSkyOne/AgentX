import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

describe("BackgroundTasksPanel", () => {
  const queryClients: QueryClient[] = [];

  function makeQueryClient() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    queryClients.push(qc);
    return qc;
  }

  afterEach(() => {
    while (queryClients.length > 0) {
      queryClients.pop()?.clear();
    }
  });

  beforeEach(async () => {
    const { useStreamStore } = await import("../src/stores/streamStore.ts");
    useStreamStore.getState().reset();
  });

  test("renders running background tasks, opens output log modal, and stops task", async () => {
    const { BackgroundTasksPanel } = await import("../src/components/chat/BackgroundTasks.tsx");
    const qc = makeQueryClient();
    const stopped: Array<{ agentId: string; taskId: string }> = [];

    const mockApi = {
      backgroundTasks: async () => [
        {
          id: "bg_1",
          agentId: "ag_1",
          kind: "shell" as const,
          description: "Dev server",
          command: "bun dev",
          status: "running" as const,
          hasOutput: true,
          startedAt: Date.now() - 5000,
          endedAt: null,
        },
        {
          id: "bg_2",
          agentId: "ag_2",
          kind: "subagent" as const,
          description: "Long job",
          command: null,
          status: "running" as const,
          hasOutput: false,
          startedAt: Date.now() - 3_725_000,
          endedAt: null,
        },
        {
          id: "bg_3",
          agentId: "ag_3",
          kind: "monitor" as const,
          description: "Medium job",
          command: null,
          status: "running" as const,
          hasOutput: false,
          startedAt: Date.now() - 125_000,
          endedAt: null,
        },
      ],
      backgroundTaskOutput: async () => ({
        output: "Listening on :3000\nReady",
        truncated: true,
      }),
      stopBackgroundTask: async (_t: unknown, _id: unknown, agentId: string, taskId: string) => {
        stopped.push({ agentId, taskId });
        return { ok: true };
      },
    };

    const { getByText, getAllByText, getByRole, getByTestId } = rtl.render(
      <QueryClientProvider client={qc}>
        <BackgroundTasksPanel
          api={mockApi as never}
          userId="usr_1"
          token="tok_1"
          convType="channel"
          convId="ch_1"
        />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => {
      expect(getByTestId("background-tasks-panel")).toBeTruthy();
      expect(getByText("Dev server")).toBeTruthy();
    });

    // Toggle output log view & open modal
    rtl.fireEvent.click(getByRole("button", { name: "Show output" }));
    await rtl.waitFor(() => {
      expect(getByText(/Listening on :3000/)).toBeTruthy();
      expect(getByText("Earlier output omitted.")).toBeTruthy();
    });
    rtl.fireEvent.click(getByRole("button", { name: "Open output log modal" }));
    await rtl.waitFor(() => {
      expect(getAllByText("Dev server").length).toBeGreaterThanOrEqual(2);
    });
    rtl.fireEvent.click(getByRole("button", { name: "Close" }));
    rtl.fireEvent.click(getByRole("button", { name: "Hide output" }));
    expect(rtl.within(document.body).queryByText(/Listening on :3000/)).toBeNull();
    expect(getByRole("button", { name: "Show output" })).toBeTruthy();
    rtl.fireEvent.click(getByText("Background tasks"));
    rtl.fireEvent.click(getByText("Background tasks"));

    // Stop task bg_1 explicitly
    const bg1Stop = document.querySelector('[data-task-id="bg_1"] button[aria-label="Stop task"]');
    if (!bg1Stop) throw new Error("Missing stop button for bg_1");
    rtl.fireEvent.click(bg1Stop);
    await rtl.waitFor(() => {
      expect(stopped).toEqual([{ agentId: "ag_1", taskId: "bg_1" }]);
    });
  });

  test("surfaces output fetch error and stop failure", async () => {
    const { BackgroundTasksPanel } = await import("../src/components/chat/BackgroundTasks.tsx");
    const qc = makeQueryClient();
    const mockApi = {
      backgroundTasks: async () => [
        {
          id: "bg_err",
          agentId: "ag_1",
          kind: "shell" as const,
          description: "Failing job",
          command: "fail",
          status: "running" as const,
          hasOutput: true,
          startedAt: Date.now() - 1000,
          endedAt: null,
        },
      ],
      backgroundTaskOutput: async () => {
        throw new Error("Output unavailable");
      },
      stopBackgroundTask: async () => {
        throw new Error("Stop rejected");
      },
    };
    const { getByText, getByRole } = rtl.render(
      <QueryClientProvider client={qc}>
        <BackgroundTasksPanel
          api={mockApi as never}
          userId="usr_1"
          token="tok_1"
          convType="channel"
          convId="ch_err"
        />
      </QueryClientProvider>,
    );
    await rtl.waitFor(() => expect(getByText("Failing job")).toBeTruthy());
    rtl.fireEvent.click(getByRole("button", { name: "Show output" }));
    await rtl.waitFor(() => expect(getByText("Could not load output.")).toBeTruthy());
    rtl.fireEvent.click(getByRole("button", { name: "Stop task" }));
    await rtl.waitFor(() => expect(getByText("Stop rejected")).toBeTruthy());
  });
});
