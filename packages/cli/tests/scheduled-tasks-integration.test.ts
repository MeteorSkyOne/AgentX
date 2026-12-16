import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScheduledTask, ScheduledTaskRun } from "@agentx/plugin-scheduled-tasks/schema";
import { registerScheduledTasksWebPlugin } from "@agentx/plugin-scheduled-tasks/web";
import { useSlotStore } from "@agentx/web-core";
import { assembleAgentX } from "../src/cli.ts";

async function waitFor<T>(fn: () => T | Promise<T>, pred: (v: T) => boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(25);
  }
  return last;
}

describe("M3 Batch 2: Kernel + @agentx/plugin-scheduled-tasks full-stack integration (TDD)", () => {
  test("blocks shell tasks by default when AGENTX_SCHEDULED_SHELL_ENABLED is unset in real Kernel", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-default-off-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(wsDir, { recursive: true });
    const prevEnv = process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
    delete process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
    const kernel = await assembleAgentX({ dbPath, setupToken: "sched-off" });
    await kernel.start();
    try {
      const setup = await kernel.auth.setupAdmin({
        setupToken: "sched-off",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Off",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "OffProj",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const res = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${setup.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Should Reject Default Off",
            kind: "shell_command",
            schedule: "@daily",
            command: "echo no",
          }),
        },
      );
      expect(res.status).toBe(403);
    } finally {
      await kernel.shutdown();
      if (prevEnv === undefined) {
        delete process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
      } else {
        process.env.AGENTX_SCHEDULED_SHELL_ENABLED = prevEnv;
      }
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("executes real agent_prompt, forum_post, and admin-scoped shell tasks with SQLite persistence across restarts and UI slot registration", async () => {
    const prevShellEnv = process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
    process.env.AGENTX_SCHEDULED_SHELL_ENABLED = "true";
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-int-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(wsDir, { recursive: true });

    let token = "";
    let memberToken = "";
    let projectId = "";
    let textChannelId = "";
    let forumChannelId = "";
    let shellTaskId = "";

    // 1. First boot: setup owner, regular member, project, text/forum channels, and Fake agent
    {
      const kernel = await assembleAgentX({ dbPath, setupToken: "sched-setup" });
      await kernel.start();
      try {
        const setup = await kernel.auth.setupAdmin({
          setupToken: "sched-setup",
          username: "alice",
          displayName: "Alice",
          password: "password123",
          orgName: "Org A",
        });
        token = setup.token;

        // Add a non-admin 'member' user to Org A directly in SQLite to verify Shell RBAC end-to-end
        const pwHash = await Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });
        const now = Date.now();
        kernel.db.sqlite
          .query(
            "INSERT INTO users (id, username, display_name, password_hash, password_updated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run("usr_member_a", "charlie", "Charlie", pwHash, now, now, now);
        kernel.db.sqlite
          .query("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
          .run(setup.org.id, "usr_member_a", "member", now);
        const memberLogin = await kernel.auth.login("charlie", "password123");
        memberToken = memberLogin.token;

        const ws = kernel.chat.createWorkspace({
          orgId: setup.org.id,
          name: "Main WS",
          path: wsDir,
          createdBy: setup.user.id,
        });
        const project = kernel.chat.createProject({
          orgId: setup.org.id,
          name: "SchedProj",
          workspaceId: ws.id,
          createdBy: setup.user.id,
        });
        projectId = project.id;

        const textCh = kernel.chat.createChannel({
          orgId: setup.org.id,
          projectId: project.id,
          type: "text",
          name: "updates",
        });
        textChannelId = textCh.id;

        const forumCh = kernel.chat.createChannel({
          orgId: setup.org.id,
          projectId: project.id,
          type: "forum",
          name: "digests",
        });
        forumChannelId = forumCh.id;

        const bot = kernel.chat.createAgent({
          orgId: setup.org.id,
          kind: "fake",
          name: "SchedBot",
          handle: "schedbot",
          configWorkspaceId: ws.id,
          defaultWorkspaceId: ws.id,
        });
        kernel.chat.setConversationMembers("channel", textCh.id, [{ agentId: bot.id }]);
        kernel.chat.setConversationMembers("channel", forumCh.id, [{ agentId: bot.id }]);

        const ownerHeaders = {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        };
        const memberHeaders = {
          authorization: `Bearer ${memberToken}`,
          "content-type": "application/json",
        };

        // Member is blocked from creating shell tasks (403)
        const deniedShell = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${projectId}/tasks`,
          {
            method: "POST",
            headers: memberHeaders,
            body: JSON.stringify({
              name: "Member Shell",
              kind: "shell_command",
              schedule: "@daily",
              command: "echo blocked",
            }),
          },
        );
        expect(deniedShell.status).toBe(403);

        // Owner creates & executes a real shell task
        const shellRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${projectId}/tasks`,
          {
            method: "POST",
            headers: ownerHeaders,
            body: JSON.stringify({
              name: "Echo Check",
              kind: "shell_command",
              schedule: "0 9 * * *",
              timezone: "UTC",
              command: "echo KERNEL_SCHED_SHELL_OK",
            }),
          },
        );
        expect(shellRes.status).toBe(201);
        const shellTask = ((await shellRes.json()) as { task: ScheduledTask }).task;
        shellTaskId = shellTask.id;

        const runShellRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${shellTaskId}/run`,
          { method: "POST", headers: ownerHeaders },
        );
        expect(runShellRes.status).toBe(200);

        const shellRuns = await waitFor(
          async () => {
            const res = await kernel.httpApp.request(
              `/api/plugins/scheduled-tasks/tasks/${shellTaskId}/runs`,
              { headers: ownerHeaders },
            );
            return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs;
          },
          (runs) => runs[0]?.status === "completed",
        );
        expect(shellRuns[0]?.status).toBe("completed");
        expect(shellRuns[0]?.stdout.trim()).toBe("KERNEL_SCHED_SHELL_OK");

        // Create & run agent_prompt task -> triggers real Fake runtime reply!
        const agentRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${projectId}/tasks`,
          {
            method: "POST",
            headers: ownerHeaders,
            body: JSON.stringify({
              name: "Ping Bot",
              kind: "agent_prompt",
              schedule: "0 10 * * *",
              conversationType: "channel",
              conversationId: textChannelId,
              agentId: bot.id,
              prompt: "Scheduled hello",
              freshContext: true,
              notify: false,
            }),
          },
        );
        expect(agentRes.status).toBe(201);
        const agentTask = ((await agentRes.json()) as { task: ScheduledTask }).task;
        await kernel.httpApp.request(`/api/plugins/scheduled-tasks/tasks/${agentTask.id}/run`, {
          method: "POST",
          headers: ownerHeaders,
        });
        const agentRuns = await waitFor(
          async () => {
            const res = await kernel.httpApp.request(
              `/api/plugins/scheduled-tasks/tasks/${agentTask.id}/runs`,
              { headers: ownerHeaders },
            );
            return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs;
          },
          (runs) => runs[0]?.status === "completed",
        );
        expect(agentRuns[0]?.status).toBe("completed");
        await kernel.orchestrator.waitForIdle(5_000);

        const textMsgs = kernel.chat.listMessages("channel", textChannelId, 20);
        expect(
          textMsgs.some(
            (m) =>
              m.senderType === "system" &&
              m.senderId === "scheduled" &&
              m.metadata?.scheduled === true,
          ),
        ).toBe(true);
        expect(
          textMsgs.some((m) => m.senderType === "agent" && m.body.includes("Scheduled hello")),
        ).toBe(true);

        // Create & run forum_post task -> creates thread + triggers real Fake runtime reply!
        const forumRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${projectId}/tasks`,
          {
            method: "POST",
            headers: ownerHeaders,
            body: JSON.stringify({
              name: "Daily Digest",
              kind: "forum_post",
              schedule: "0 8 * * *",
              conversationId: forumChannelId,
              agentId: bot.id,
              // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder template under test
              postTitle: "${task} - ${date}",
              prompt: "Write digest",
            }),
          },
        );
        expect(forumRes.status).toBe(201);
        const forumTask = ((await forumRes.json()) as { task: ScheduledTask }).task;
        await kernel.httpApp.request(`/api/plugins/scheduled-tasks/tasks/${forumTask.id}/run`, {
          method: "POST",
          headers: ownerHeaders,
        });
        await kernel.orchestrator.waitForIdle(5_000);

        const forumRuns = await waitFor(
          async () => {
            const res = await kernel.httpApp.request(
              `/api/plugins/scheduled-tasks/tasks/${forumTask.id}/runs`,
              { headers: ownerHeaders },
            );
            return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs;
          },
          (runs) => runs[0]?.status === "completed",
        );
        const createdThreadId = forumRuns[0]?.threadId;
        expect(createdThreadId).toBeTruthy();
        const threadMsgs = kernel.chat.listMessages("thread", createdThreadId ?? "", 20);
        expect(
          threadMsgs.some((m) => m.senderType === "agent" && m.body.includes("Write digest")),
        ).toBe(true);
      } finally {
        await kernel.shutdown();
      }
    }

    // 2. Restart with fresh kernel on the same SQLite DB -> p_scheduler_* tasks & runs persist!
    {
      const kernel2 = await assembleAgentX({ dbPath, setupToken: "sched-setup" });
      await kernel2.start();
      try {
        const headers = { authorization: `Bearer ${token}` };
        const listRes = await kernel2.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${projectId}/tasks`,
          { headers },
        );
        expect(listRes.status).toBe(200);
        const tasks = ((await listRes.json()) as { tasks: ScheduledTask[] }).tasks;
        expect(tasks.length).toBe(3);

        const runsRes = await kernel2.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${shellTaskId}/runs`,
          { headers },
        );
        expect(runsRes.status).toBe(200);
        const runs = ((await runsRes.json()) as { runs: ScheduledTaskRun[] }).runs;
        expect(runs[0]?.stdout.trim()).toBe("KERNEL_SCHED_SHELL_OK");

        // Verify UI Slot registration & LIFO cleanup
        const dispose = registerScheduledTasksWebPlugin({
          registerSlot: (slotId, entry) => useSlotStore.getState().register(slotId, entry),
        });
        expect(
          useSlotStore
            .getState()
            .getSlot("nav.projectViews")
            .some((e) => e.id === "scheduled-tasks"),
        ).toBe(true);
        dispose();
        expect(
          useSlotStore
            .getState()
            .getSlot("nav.projectViews")
            .some((e) => e.id === "scheduled-tasks"),
        ).toBe(false);
      } finally {
        await kernel2.shutdown();
        if (prevShellEnv === undefined) {
          delete process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
        } else {
          process.env.AGENTX_SCHEDULED_SHELL_ENABLED = prevShellEnv;
        }
        rmSync(base, { recursive: true, force: true });
      }
    }
  });
});
