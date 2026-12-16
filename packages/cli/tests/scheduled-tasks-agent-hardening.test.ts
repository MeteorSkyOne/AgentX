import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScheduledTask, ScheduledTaskRun } from "@agentx/plugin-scheduled-tasks/schema";
import type {
  AgentRuntimeProvider,
  AgentSessionHandle,
  Message,
  RuntimeEvent,
  StartSessionRequest,
} from "@agentx/plugin-sdk";
import { assembleAgentX } from "../src/cli.ts";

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

describe("Scheduled Tasks Batch 2 Hardening (TDD): Agent run lifecycle, target scoping, freshContext, and notify metadata", () => {
  test("tracks actual Agent Run completion, blocks duplicate triggers while active, cancels on reload, waits for all targets, and is independent of other channels", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-b2-life-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    mkdirSync(wsDir, { recursive: true });

    const kernel = await assembleAgentX({ dbPath, setupToken: "b2-life" });
    await kernel.start();
    try {
      const setup = await kernel.auth.setupAdmin({
        setupToken: "b2-life",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org B2",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj B2",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const chMain = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "main",
      });
      const chOther = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "other",
      });
      const chMulti = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "multi",
      });

      const alpha = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "fake",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      const beta = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "fake",
        name: "Beta",
        handle: "beta",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chMain.id, [{ agentId: alpha.id }]);
      kernel.chat.setConversationMembers("channel", chOther.id, [{ agentId: beta.id }]);
      kernel.chat.setConversationMembers("channel", chMulti.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);

      // Start an unrelated long-running [ask] on #other to prove scheduled tasks on #main do NOT block on other channels
      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "channel",
        conversationId: chOther.id,
        senderId: setup.user.id,
        body: "[ask] Other channel stays busy?",
      });
      await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chOther.id),
        (qs) => qs.length === 1,
      );

      // 1a. Create [ask] scheduled task on #main
      const askTaskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Interactive Check",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chMain.id,
            agentId: alpha.id,
            prompt: "[ask] Ready?",
          }),
        },
      );
      expect(askTaskRes.status).toBe(201);
      const askTask = ((await askTaskRes.json()) as { task: ScheduledTask }).task;

      // Trigger first run -> agent pauses at [ask]
      const r1Res = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${askTask.id}/run`,
        { method: "POST", headers },
      );
      expect(r1Res.status).toBe(200);
      const r1 = ((await r1Res.json()) as { run: ScheduledTaskRun }).run;

      const q1 = await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chMain.id),
        (qs) => qs.length === 1,
      );
      expect(q1.length).toBe(1);

      // While Agent is waiting for answer, run MUST still be 'running' (NOT 'completed')
      const midRunsRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${askTask.id}/runs`,
        { headers },
      );
      const midRuns = ((await midRunsRes.json()) as { runs: ScheduledTaskRun[] }).runs;
      expect(midRuns.find((r) => r.id === r1.id)?.status).toBe("running");

      // Second trigger while active -> MUST be 'skipped' with 0 queued prompts
      const r2Res = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${askTask.id}/run`,
        { method: "POST", headers },
      );
      expect(r2Res.status).toBe(200);
      const r2 = ((await r2Res.json()) as { run: ScheduledTaskRun }).run;
      expect(r2.status).toBe("skipped");
      expect(r2.error).toContain("previous run still active");
      expect(kernel.orchestrator.listQueuedPrompts("channel", chMain.id).length).toBe(0);

      // Answer the first question -> completes independently of #other's busy run!
      await kernel.orchestrator.respondToInputRequest(
        "channel",
        chMain.id,
        q1[0]?.questionId ?? "",
        "proceed",
      );
      const doneR1 = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${askTask.id}/runs`,
            { headers },
          );
          const list = ((await res.json()) as { runs: ScheduledTaskRun[] }).runs;
          return list.find((r) => r.id === r1.id);
        },
        (r) => r?.status === "completed",
        3_000,
      );
      expect(doneR1?.status).toBe("completed");
      expect(doneR1?.messageId).toBeTruthy();
      expect(kernel.orchestrator.listPendingInputRequests("channel", chMain.id).length).toBe(0);

      // 1b. Trigger again and cancel the Agent run -> scheduled run MUST record 'failed' AND preserve messageId
      const r3Res = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${askTask.id}/run`,
        { method: "POST", headers },
      );
      const r3 = ((await r3Res.json()) as { run: ScheduledTaskRun }).run;
      await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chMain.id),
        (qs) => qs.length === 1,
      );
      await kernel.orchestrator.cancelRun("channel", chMain.id, alpha.id);
      const canceledR3 = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${askTask.id}/runs`,
            { headers },
          );
          const list = ((await res.json()) as { runs: ScheduledTaskRun[] }).runs;
          return list.find((r) => r.id === r3.id);
        },
        (r) => r?.status === "failed",
        3_000,
      );
      expect(canceledR3?.status).toBe("failed");
      expect(canceledR3?.messageId).toBeTruthy();

      // 1c. Multi-agent task on #multi: waits for BOTH alpha AND beta to settle before marking 'completed'
      const multiRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Multi Agent Ask",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chMulti.id,
            prompt: "[ask] Both confirm?",
          }),
        },
      );
      const multiTask = ((await multiRes.json()) as { task: ScheduledTask }).task;
      const rmRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${multiTask.id}/run`,
        { method: "POST", headers },
      );
      const rm = ((await rmRes.json()) as { run: ScheduledTaskRun }).run;
      const multiQs = await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chMulti.id),
        (qs) => qs.length === 2,
      );
      expect(multiQs.length).toBe(2);

      // Answer ONLY the first agent -> run MUST still be 'running'!
      await kernel.orchestrator.respondToInputRequest(
        "channel",
        chMulti.id,
        multiQs[0]?.questionId ?? "",
        "proceed",
      );
      await waitFor(
        () => kernel.orchestrator.listActiveRuns("channel", chMulti.id),
        (runs) => runs.length === 1,
      );
      const partialRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${multiTask.id}/runs`,
        { headers },
      );
      const partialRun = ((await partialRes.json()) as { runs: ScheduledTaskRun[] }).runs.find(
        (r) => r.id === rm.id,
      );
      expect(partialRun?.status).toBe("running");

      // Answer the second agent -> NOW completes!
      await kernel.orchestrator.respondToInputRequest(
        "channel",
        chMulti.id,
        multiQs[1]?.questionId ?? "",
        "proceed",
      );
      const fullMulti = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${multiTask.id}/runs`,
            { headers },
          );
          const list = ((await res.json()) as { runs: ScheduledTaskRun[] }).runs;
          return list.find((r) => r.id === rm.id);
        },
        (r) => r?.status === "completed",
        3_000,
      );
      expect(fullMulti?.status).toBe("completed");

      // 1d. Reload scheduled-tasks while an Agent run is waiting on [ask] -> cancels that Agent run cleanly
      const rReloadRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${askTask.id}/run`,
        { method: "POST", headers },
      );
      const rReload = ((await rReloadRes.json()) as { run: ScheduledTaskRun }).run;
      await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chMain.id),
        (qs) => qs.length === 1,
      );
      await kernel.engine.reloadPlugin("scheduled-tasks");
      expect(kernel.orchestrator.listActiveRuns("channel", chMain.id).length).toBe(0);
      const afterReloadRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${askTask.id}/runs`,
        { headers },
      );
      const afterReloadRun = (
        (await afterReloadRes.json()) as { runs: ScheduledTaskRun[] }
      ).runs.find((r) => r.id === rReload.id);
      expect(afterReloadRun?.status).toBe("failed");

      // 1e. Real timer trigger after two plugin reloads: fires once, stays 'running' while waiting on [ask], manual follow-up is 'skipped' with 0 queued
      const nowMs = Date.now();
      kernel.db.sqlite
        .query("UPDATE p_scheduler_tasks SET next_run_at = ? WHERE id = ?")
        .run(nowMs + 250, askTask.id);
      await kernel.engine.reloadPlugin("scheduled-tasks");
      await kernel.engine.reloadPlugin("scheduled-tasks");

      const timerQs = await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chMain.id),
        (qs) => qs.length === 1,
        3_000,
      );
      expect(timerQs.length).toBe(1);
      const afterTimerRuns = (
        (await (
          await kernel.httpApp.request(`/api/plugins/scheduled-tasks/tasks/${askTask.id}/runs`, {
            headers,
          })
        ).json()) as { runs: ScheduledTaskRun[] }
      ).runs;
      expect(afterTimerRuns[0]?.trigger).toBe("scheduled");
      expect(afterTimerRuns[0]?.status).toBe("running");

      const dupManualRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${askTask.id}/run`,
        { method: "POST", headers },
      );
      const dupManual = ((await dupManualRes.json()) as { run: ScheduledTaskRun }).run;
      expect(dupManual.status).toBe("skipped");
      expect(kernel.orchestrator.listQueuedPrompts("channel", chMain.id).length).toBe(0);

      await kernel.orchestrator.respondToInputRequest(
        "channel",
        chMain.id,
        timerQs[0]?.questionId ?? "",
        "proceed",
      );
      const timerDone = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${askTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === afterTimerRuns[0]?.id,
          );
        },
        (r) => r?.status === "completed",
        3_000,
      );
      expect(timerDone?.status).toBe("completed");

      // Clean up #other busy run
      await kernel.orchestrator.cancelRun("channel", chOther.id);
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("enforces explicit agentId routing without mutating prompt, scopes forum thread members by mention, and propagates notify=false before message.created and onto replies", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-b2-scope-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    mkdirSync(wsDir, { recursive: true });

    const kernel = await assembleAgentX({ dbPath, setupToken: "b2-scope" });
    await kernel.start();
    try {
      const setup = await kernel.auth.setupAdmin({
        setupToken: "b2-scope",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Scope",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj Scope",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const chText = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "general",
      });
      const chForum = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "forum",
        name: "forum",
      });
      const alpha = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "fake",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      const beta = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "fake",
        name: "Beta",
        handle: "beta",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chText.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);
      kernel.chat.setConversationMembers("channel", chForum.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);

      const emittedMessages: Message[] = [];
      kernel.engine.events.subscribe("message.created", "test-spy", (payload) => {
        const ev = payload as { message: Message };
        emittedMessages.push(ev.message);
      });

      // 2a. Explicit agentId=alpha with prompt mentioning @beta + notify=false
      const explicitRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Alpha Only With Beta Text",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chText.id,
            agentId: alpha.id,
            prompt: "Please summarize @beta updates",
            notify: false,
          }),
        },
      );
      expect(explicitRes.status).toBe(201);
      const explicitTask = ((await explicitRes.json()) as { task: ScheduledTask }).task;
      const runRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${explicitTask.id}/run`,
        { method: "POST", headers },
      );
      const run = ((await runRes.json()) as { run: ScheduledTaskRun }).run;

      const completedRun = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${explicitTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === run.id,
          );
        },
        (r) => r?.status === "completed",
        3_000,
      );
      expect(completedRun?.status).toBe("completed");

      const textMsgs = kernel.chat.listMessages("channel", chText.id, 50);
      const userMsg = textMsgs.find((m) => m.id === completedRun?.messageId);
      const agentReplies = textMsgs.filter((m) => m.senderType === "agent");
      // Prompt body MUST NOT have @alpha prepended
      expect(userMsg).toMatchObject({
        senderType: "system",
        senderId: "scheduled",
        body: "Please summarize @beta updates",
        metadata: { scheduledBy: setup.user.id },
      });
      // ONLY alpha replied, NOT beta
      expect(agentReplies.map((m) => m.senderId)).toEqual([alpha.id]);

      // P2 #1: suppressNotifications MUST be present on BOTH emitted events AND persisted rows for scheduled prompt + agent reply
      const emittedUser = emittedMessages.find((m) => m.id === userMsg?.id);
      const emittedReply = emittedMessages.find((m) => m.id === agentReplies[0]?.id);
      expect(emittedUser?.metadata.suppressNotifications).toBe(true);
      expect(userMsg?.metadata.suppressNotifications).toBe(true);
      expect(emittedReply?.metadata.suppressNotifications).toBe(true);
      expect(agentReplies[0]?.metadata.suppressNotifications).toBe(true);

      // 2b. Forum post with NO agentId and prompt "@alpha digest" -> thread members MUST be scoped to [alpha] only
      const forumRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Mention Scoped Forum",
            kind: "forum_post",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chForum.id,
            prompt: "@alpha digest",
            // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder template under test
            postTitle: "Digest ${task}",
          }),
        },
      );
      expect(forumRes.status).toBe(201);
      const forumTask = ((await forumRes.json()) as { task: ScheduledTask }).task;
      const forumRunRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${forumTask.id}/run`,
        { method: "POST", headers },
      );
      const forumRun = ((await forumRunRes.json()) as { run: ScheduledTaskRun }).run;
      const doneForum = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${forumTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === forumRun.id,
          );
        },
        (r) => r?.status === "completed",
        3_000,
      );
      expect(doneForum?.threadId).toBeTruthy();
      const threadId = doneForum?.threadId ?? "";
      const threadMembers = kernel.chat.resolveConversationMembers("thread", threadId);
      expect(threadMembers.map((m) => m.agent.id)).toEqual([alpha.id]);

      // Send a follow-up message without any @mention -> ONLY alpha should reply!
      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "thread",
        conversationId: threadId,
        senderId: setup.user.id,
        body: "follow-up with no mention",
      });
      await kernel.orchestrator.waitForIdle(3_000);
      const threadMsgs = kernel.chat.listMessages("thread", threadId, 50);
      const followUpReplies = threadMsgs.filter((m) => m.senderType === "agent");
      expect(followUpReplies.every((m) => m.senderId === alpha.id)).toBe(true);
      expect(followUpReplies.length).toBe(2);
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("isolates freshContext to targeted agents only and applies freshContext at slot acquisition when queued behind an active run", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-b2-fresh-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    mkdirSync(wsDir, { recursive: true });

    const kernel = await assembleAgentX({ dbPath, setupToken: "b2-fresh" });
    await kernel.start();
    try {
      const setup = await kernel.auth.setupAdmin({
        setupToken: "b2-fresh",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Fresh",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj Fresh",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "fresh-ch",
      });

      // Register a spy runtime that persists non-synthetic session IDs and records previousSessionId per call
      const observedPreviousIds: Array<{ agentId: string; previousSessionId: string | undefined }> =
        [];
      let sessCounter = 0;
      const fakeProvider = kernel.runtimes.get("fake");
      expect(fakeProvider).toBeDefined();
      const spyProvider: AgentRuntimeProvider = {
        kind: "spy-fake",
        displayName: "Spy Fake",
        async startSession(
          req: StartSessionRequest,
          signal?: AbortSignal,
        ): Promise<AgentSessionHandle> {
          observedPreviousIds.push({
            agentId: req.agentId,
            previousSessionId: req.previousSessionId,
          });
          const inner = await (fakeProvider as AgentRuntimeProvider).startSession(req, signal);
          const mySid = `spy-sid-${++sessCounter}`;
          return {
            send: (input, s) => inner.send(input, s),
            events: (): AsyncIterable<RuntimeEvent> => inner.events(),
            currentSessionId: () => mySid,
            isAlive: () => inner.isAlive(),
            close: () => inner.close(),
            respondToInputRequest: (qid, ans) => inner.respondToInputRequest(qid, ans),
          };
        },
      };
      kernel.runtimes.register(spyProvider);

      const alpha = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "spy-fake",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      const beta = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "spy-fake",
        name: "Beta",
        handle: "beta",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);

      // Seed existing sessions for both alpha and beta
      kernel.chat.upsertAgentSession({
        agentId: alpha.id,
        conversationType: "channel",
        conversationId: ch.id,
        providerSessionId: "previous-alpha",
        status: "idle",
      });
      kernel.chat.upsertAgentSession({
        agentId: beta.id,
        conversationType: "channel",
        conversationId: ch.id,
        providerSessionId: "previous-beta",
        status: "idle",
      });

      // 3a. Mention-targeted freshContext task -> MUST NOT wipe beta's session!
      const freshTaskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Fresh Alpha Only",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: ch.id,
            prompt: "@alpha fresh please",
            freshContext: true,
          }),
        },
      );
      expect(freshTaskRes.status).toBe(201);
      const freshTask = ((await freshTaskRes.json()) as { task: ScheduledTask }).task;

      const r1Res = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${freshTask.id}/run`,
        { method: "POST", headers },
      );
      const r1 = ((await r1Res.json()) as { run: ScheduledTaskRun }).run;
      await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${freshTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === r1.id,
          );
        },
        (r) => r?.status === "completed",
        3_000,
      );

      expect(observedPreviousIds.at(-1)).toEqual({
        agentId: alpha.id,
        previousSessionId: undefined,
      });
      expect(kernel.chat.getAgentSession(beta.id, "channel", ch.id)?.providerSessionId).toBe(
        "previous-beta",
      );

      // 3b. Foreground turn occupies alpha ([ask]) -> trigger freshContext task (queues) -> finish foreground (persists new session) -> queued freshContext MUST receive previousSessionId=undefined!
      const chSolo = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "fresh-solo",
      });
      kernel.chat.setConversationMembers("channel", chSolo.id, [{ agentId: alpha.id }]);
      const freshSoloRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Fresh Solo Queued",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chSolo.id,
            agentId: alpha.id,
            prompt: "queued fresh prompt",
            freshContext: true,
          }),
        },
      );
      expect(freshSoloRes.status).toBe(201);
      const freshSoloTask = ((await freshSoloRes.json()) as { task: ScheduledTask }).task;

      observedPreviousIds.length = 0;
      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "channel",
        conversationId: chSolo.id,
        senderId: setup.user.id,
        body: "[ask] Hold slot?",
      });
      const fgQs = await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chSolo.id),
        (qs) => qs.length === 1,
      );
      expect(fgQs.length).toBe(1);

      const r2Res = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${freshSoloTask.id}/run`,
        { method: "POST", headers },
      );
      const r2 = ((await r2Res.json()) as { run: ScheduledTaskRun }).run;

      // Confirm scheduled prompt is queued while foreground holds alpha
      await waitFor(
        () => kernel.orchestrator.listQueuedPrompts("channel", chSolo.id),
        (q) => q.length === 1,
      );

      // Answer foreground turn -> foreground finishes and persists its spy-sid-N session ID
      await kernel.orchestrator.respondToInputRequest(
        "channel",
        chSolo.id,
        fgQs[0]?.questionId ?? "",
        "proceed",
      );

      // Wait for queued freshContext scheduled run to complete
      const doneR2 = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${freshSoloTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === r2.id,
          );
        },
        (r) => r?.status === "completed",
        3_000,
      );
      expect(doneR2?.status).toBe("completed");
      // Index 0 = foreground turn, Index 1 = queued freshContext turn (MUST be undefined!)
      expect(observedPreviousIds.length).toBe(2);
      expect(observedPreviousIds[1]?.previousSessionId).toBeUndefined();
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
