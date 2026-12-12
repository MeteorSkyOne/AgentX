import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AuthServiceContract,
  ChatServiceContract,
  Organization,
  Project,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import type { ScheduledTask, ScheduledTaskRun } from "../src/schema.ts";
import { MAX_TASK_OUTPUT_BYTES } from "../src/schema.ts";
import {
  createScheduledTasksPlugin,
  type ScheduledTaskScheduler,
  ScheduledTaskStore,
} from "../src/server/index.ts";
import { executeShellCommand } from "../src/server/shell.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(fn: () => T | Promise<T>, pred: (v: T) => boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(20);
  }
  return last;
}

function createMinimalShellHarness(options: {
  wsDir: string;
  shellEnabled?: boolean;
  shellKillGraceMs?: number;
}) {
  const host = createTestHost();
  const now = Date.now();
  const owner: User = {
    id: "usr_owner",
    username: "alice",
    displayName: "Alice",
    createdAt: now,
    updatedAt: now,
  };
  const ws: Workspace = {
    id: "ws_a",
    orgId: "org_a",
    type: "local",
    name: "WS A",
    path: options.wsDir,
    config: {},
    createdBy: owner.id,
    createdAt: now,
    updatedAt: now,
  };
  const proj: Project = {
    id: "prj_a",
    orgId: "org_a",
    name: "Alpha",
    workspaceId: ws.id,
    createdBy: owner.id,
    createdAt: now,
    updatedAt: now,
  };
  const org: Organization = {
    id: "org_a",
    name: "Org A",
    role: "owner",
    createdAt: now,
    updatedAt: now,
  };

  const chatStub: ChatServiceContract = {
    getWorkspace: (id) => (id === ws.id ? ws : null),
    listWorkspaces: (orgId) => (orgId === "org_a" ? [ws] : []),
    getProject: (id) => (id === proj.id ? proj : null),
    listProjects: (orgId) => (orgId === "org_a" ? [proj] : []),
    getChannel: () => null,
    listChannels: () => [],
    getThread: () => null,
    listThreads: () => [],
    resolveConversationOrgId: () => null,
    resolveConversationProject: () => null,
  };
  const authStub: AuthServiceContract = {
    isOrgMember: (userId, orgId) => userId === owner.id && orgId === "org_a",
    listOrganizationsForUser: (userId) => (userId === owner.id ? [org] : []),
  };

  host.engine.provideHostService("chat", chatStub);
  host.engine.provideHostService("auth", authStub);

  let currentScheduler: ScheduledTaskScheduler | null = null;
  const plugin = createScheduledTasksPlugin({
    shellEnabled: options.shellEnabled,
    shellKillGraceMs: options.shellKillGraceMs ?? 150,
    onSchedulerReady: (s) => {
      currentScheduler = s;
    },
  });
  host.register(plugin);

  const app = new Hono<{ Variables: { user: User } }>();
  app.use("*", async (c, next) => {
    c.set("user", owner);
    await next();
  });
  app.route("/api/plugins", host.routers.createDispatcher());

  return { host, app, plugin, getScheduler: () => currentScheduler };
}

describe("Scheduled Tasks Batch 1 Hardening (TDD): shell default, process-group cleanup, reload terminal guard, and UTF-8 output ceiling", () => {
  test("defaults shellEnabled to false when AGENTX_SCHEDULED_SHELL_ENABLED is unset, and honors explicit true/false", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-sched-default-shell-"));
    const prevEnv = process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
    try {
      delete process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
      const unsetHarness = createMinimalShellHarness({ wsDir });
      try {
        await unsetHarness.host.start();
        const res = await unsetHarness.app.request(
          "/api/plugins/scheduled-tasks/projects/prj_a/tasks",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "Default Shell Off",
              kind: "shell_command",
              schedule: "@daily",
              command: "echo should-block",
            }),
          },
        );
        expect(res.status).toBe(403);
      } finally {
        await unsetHarness.host.close();
      }

      process.env.AGENTX_SCHEDULED_SHELL_ENABLED = "false";
      const falseHarness = createMinimalShellHarness({ wsDir });
      try {
        await falseHarness.host.start();
        const res = await falseHarness.app.request(
          "/api/plugins/scheduled-tasks/projects/prj_a/tasks",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "False Shell Off",
              kind: "shell_command",
              schedule: "@daily",
              command: "echo should-block",
            }),
          },
        );
        expect(res.status).toBe(403);
      } finally {
        await falseHarness.host.close();
      }

      process.env.AGENTX_SCHEDULED_SHELL_ENABLED = "true";
      const trueHarness = createMinimalShellHarness({ wsDir });
      try {
        await trueHarness.host.start();
        const res = await trueHarness.app.request(
          "/api/plugins/scheduled-tasks/projects/prj_a/tasks",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "True Shell On",
              kind: "shell_command",
              schedule: "@daily",
              command: "echo allowed",
            }),
          },
        );
        expect(res.status).toBe(201);
      } finally {
        await trueHarness.host.close();
      }
    } finally {
      if (prevEnv === undefined) {
        delete process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
      } else {
        process.env.AGENTX_SCHEDULED_SHELL_ENABLED = prevEnv;
      }
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("enforces timeout and kills surviving process group when parent exits early while child holds stdout", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-sched-early-exit-"));
    const pidFile = join(wsDir, "child.pid");
    try {
      const start = Date.now();
      const res = await executeShellCommand({
        command: `(sleep 2.2; echo late) & echo $! > "${pidFile}"; exit 0`,
        workspacePath: wsDir,
        timeoutSeconds: 1,
        killGraceMs: 120,
      });
      const elapsed = Date.now() - start;

      expect(res.status).toBe("failed");
      expect(res.error).toBe("command timed out");
      expect(elapsed).toBeLessThan(1_800);

      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(0);
      expect(isPidAlive(childPid)).toBe(false);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("escalates to SIGKILL for child ignoring SIGTERM even after parent exits on SIGTERM", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-sched-term-child-"));
    const pidFile = join(wsDir, "term-child.pid");
    try {
      const start = Date.now();
      const res = await executeShellCommand({
        command: `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 2.2' & wait`,
        workspacePath: wsDir,
        timeoutSeconds: 1,
        killGraceMs: 120,
      });
      const elapsed = Date.now() - start;

      expect(res.status).toBe("failed");
      expect(res.error).toBe("command timed out");
      expect(elapsed).toBeLessThan(1_800);

      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(0);
      expect(isPidAlive(childPid)).toBe(false);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("plugin reload kills early-exiting parent's child process group and never overwrites recovered failed status", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-sched-reload-shell-"));
    const pidFile = join(wsDir, "reload-child.pid");
    const { host, app, plugin } = createMinimalShellHarness({
      wsDir,
      shellEnabled: true,
      shellKillGraceMs: 120,
    });
    try {
      await host.start();
      const createRes = await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Reload Early Parent",
          kind: "shell_command",
          schedule: "@daily",
          timeoutSeconds: 10,
          command: `(sleep 2; echo late-after-reload) & echo $! > "${pidFile}"; exit 0`,
        }),
      });
      expect(createRes.status).toBe(201);
      const task = ((await createRes.json()) as { task: ScheduledTask }).task;

      const runRes = await app.request(`/api/plugins/scheduled-tasks/tasks/${task.id}/run`, {
        method: "POST",
      });
      expect(runRes.status).toBe(200);
      const run = ((await runRes.json()) as { run: ScheduledTaskRun }).run;

      const childPid = await waitFor(
        () => {
          try {
            const raw = readFileSync(pidFile, "utf8").trim();
            return raw ? Number(raw) : 0;
          } catch {
            return 0;
          }
        },
        (p) => p > 0,
        2_000,
      );
      expect(childPid).toBeGreaterThan(0);

      // Give parent a brief moment to exit while child keeps stdout pipe open
      await Bun.sleep(80);
      const reloadStart = Date.now();
      await host.engine.reloadPlugin("scheduled-tasks", plugin);
      const reloadElapsed = Date.now() - reloadStart;

      expect(reloadElapsed).toBeLessThan(1_500);
      expect(isPidAlive(childPid)).toBe(false);

      // Wait briefly and verify DB status stays 'failed' and is never overwritten to 'completed'
      await Bun.sleep(150);
      const runsRes = await app.request(`/api/plugins/scheduled-tasks/tasks/${task.id}/runs`);
      const runs = ((await runsRes.json()) as { runs: ScheduledTaskRun[] }).runs;
      const recorded = runs.find((r) => r.id === run.id);
      expect(recorded?.status).toBe("failed");

      // Also verify store-level conditional update: finishing an already-terminal run returns false and keeps original status
      const sql = host.db.forPlugin("scheduled-tasks", { tablePrefix: "p_scheduler_" });
      const store = new ScheduledTaskStore(sql);
      const updated = store.finishRunAndUpdateTask(
        {
          id: run.id,
          taskId: task.id,
          status: "completed",
          error: "",
          exitCode: 0,
          stdout: "stale overwrite",
          stderr: "",
          outputTruncated: false,
          messageId: null,
          threadId: null,
          finishedAt: Date.now(),
        },
        null,
      );
      expect(updated).toBe(false);
      const afterStaleWrite = store.listRunsByTask(task.id).find((r) => r.id === run.id);
      expect(afterStaleWrite?.status).toBe("failed");
      expect(afterStaleWrite?.stdout).not.toBe("stale overwrite");
    } finally {
      await host.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("caps non-UTF-8 stdout and stderr within MAX_TASK_OUTPUT_BYTES final UTF-8 bytes and sets outputTruncated", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-sched-nonutf8-"));
    try {
      const stdoutRes = await executeShellCommand({
        command: `${JSON.stringify(process.execPath)} -e 'process.stdout.write(Buffer.alloc(60000, 0xe9))'`,
        workspacePath: wsDir,
        timeoutSeconds: 10,
      });
      expect(stdoutRes.status).toBe("completed");
      expect(Buffer.byteLength(stdoutRes.stdout, "utf8")).toBeLessThanOrEqual(
        MAX_TASK_OUTPUT_BYTES,
      );
      expect(stdoutRes.outputTruncated).toBe(true);

      const stderrRes = await executeShellCommand({
        command: `${JSON.stringify(process.execPath)} -e 'process.stderr.write(Buffer.alloc(60000, 0xe9))'`,
        workspacePath: wsDir,
        timeoutSeconds: 10,
      });
      expect(stderrRes.status).toBe("completed");
      expect(Buffer.byteLength(stderrRes.stderr, "utf8")).toBeLessThanOrEqual(
        MAX_TASK_OUTPUT_BYTES,
      );
      expect(stderrRes.outputTruncated).toBe(true);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
