import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import {
  type AgentRuntimeProvider,
  type AgentSessionHandle,
  IdPrefix,
  newId,
  type RuntimeEvent,
  type RuntimeInput,
  type TeamMetadata,
} from "@agentx/protocol";
import { organizations, orgMembers, users } from "../src/db/schema.ts";
import { createKernel } from "../src/kernel.ts";
import {
  parseDiscussCommand,
  parseTeamHandoffs,
} from "../src/services/orchestrator-team-protocol.ts";

interface ScriptedTurn {
  prompt: string;
  context?: string;
  resolveTurn: (outcome: "completed" | "failed" | "canceled", text?: string) => void;
  emitInputRequest: (question: string, options?: Array<{ label: string }>) => void;
  answerCount: () => number;
}

function createScriptedRuntime(kind: string) {
  const turns: ScriptedTurn[] = [];
  const waiters: Array<() => void> = [];

  const waitForTurn = (index: number, timeoutMs = 2_000): Promise<ScriptedTurn> => {
    const existing = turns[index];
    if (existing) return Promise.resolve(existing);
    return new Promise<ScriptedTurn>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for turn #${index} on ${kind}`)),
        timeoutMs,
      );
      const check = () => {
        const found = turns[index];
        if (found) {
          clearTimeout(timer);
          resolve(found);
        } else {
          waiters.push(check);
        }
      };
      waiters.push(check);
    });
  };

  const provider: AgentRuntimeProvider = {
    kind,
    displayName: `Scripted ${kind}`,
    async startSession() {
      const events: RuntimeEvent[] = [];
      let waiter: (() => void) | null = null;
      let done = false;
      let answers = 0;

      const push = (ev: RuntimeEvent) => {
        if (done) return;
        events.push(ev);
        if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
          done = true;
        }
        const w = waiter;
        waiter = null;
        w?.();
      };

      const handle: AgentSessionHandle = {
        send(input: RuntimeInput, signal?: AbortSignal) {
          return new Promise<void>((resolve) => {
            const finish = (outcome: "completed" | "failed" | "canceled", text?: string) => {
              if (done) {
                resolve();
                return;
              }
              if (outcome === "completed") {
                push({ type: "completed", text: text ?? `done:${input.prompt}` });
              } else if (outcome === "failed") {
                push({ type: "failed", error: text ?? "simulated failure" });
              } else {
                push({ type: "canceled" });
              }
              resolve();
            };

            const turn: ScriptedTurn = {
              prompt: input.prompt,
              context: input.context,
              resolveTurn: finish,
              emitInputRequest: (question, options = [{ label: "approve" }]) => {
                push({
                  type: "input_request",
                  request: { questionId: `q-${turns.length}`, question, options },
                });
              },
              answerCount: () => answers,
            };
            turns.push(turn);
            push({ type: "delta", text: `working:${kind}` });
            const pending = waiters.splice(0, waiters.length);
            for (const w of pending) w();

            signal?.addEventListener(
              "abort",
              () => {
                finish("canceled");
              },
              { once: true },
            );
          });
        },
        async *events() {
          while (!done || events.length > 0) {
            if (events.length === 0) {
              await new Promise<void>((r) => {
                waiter = r;
              });
            }
            while (events.length > 0) {
              const ev = events.shift();
              if (ev) yield ev;
            }
          }
        },
        currentSessionId: () => `${kind}-sess`,
        isAlive: () => !done,
        async close() {
          done = true;
          const w = waiter;
          waiter = null;
          w?.();
        },
        async respondToInputRequest() {
          answers += 1;
        },
      };
      return handle;
    },
  };

  return { provider, turns, waitForTurn };
}

describe("M2 Batch 3b: Orchestrator Team Collaboration (TDD)", () => {
  test("protocol parser handles handoff lines, code fences, blockquotes, self-handoffs, dedupe, and /discuss syntax", () => {
    const makeMember = (id: string, handle: string, name: string) => ({
      agent: {
        id,
        orgId: "org_1",
        kind: "fake",
        name,
        handle,
        description: `${name} desc`,
        systemPrompt: "",
        systemPromptMode: "append" as const,
        model: "",
        effort: "",
        configWorkspaceId: "ws_1",
        defaultWorkspaceId: null,
        flags: { enabled: true, fastMode: false, yoloMode: false, autoApprove: false },
        env: {},
        mcpConfig: { disabledTools: [], disabledPlugins: [] },
        runtimeConfig: {},
        createdAt: 1,
        updatedAt: 1,
      },
      runWorkspaceId: null,
    });

    const roster = [
      makeMember("agt_lead", "lead", "Lead"),
      makeMember("agt_dev", "dev", "Dev"),
      makeMember("agt_qa", "qa", "QA"),
    ];

    const body = [
      "Let's collaborate. Casual mention of @dev inline is ignored.",
      "```",
      "@dev inside code fence must be ignored",
      "```",
      "~~~",
      "@qa inside tilde fence must be ignored",
      "~~~",
      "> @dev inside blockquote must be ignored",
      "",
      "@lead self-handoff must be ignored",
      "@unknown unknown handle must be ignored",
      "@dev: Implement the feature",
      "  @qa - Write edge-case tests",
      "@dev Also update README",
      "@qa",
    ].join("\n");

    const handoffs = parseTeamHandoffs(roster, "agt_lead", "msg_src", body);
    expect(handoffs).toHaveLength(2);
    expect(handoffs[0]?.target.agent.id).toBe("agt_dev");
    expect(handoffs[0]?.prompt).toBe("Implement the feature\nAlso update README");
    expect(handoffs[0]?.sourceMessageId).toBe("msg_src");
    expect(handoffs[1]?.target.agent.id).toBe("agt_qa");
    expect(handoffs[1]?.prompt).toBe(
      "Write edge-case tests\nPlease respond to the previous team handoff.",
    );

    expect(parseDiscussCommand("/discuss @lead @dev Build v2")).toEqual({
      isDiscuss: true,
      targetHandles: ["lead", "dev"],
      prompt: "Build v2",
    });
    expect(parseDiscussCommand("hello world")).toEqual({
      isDiscuss: false,
      targetHandles: [],
      prompt: "",
    });
  });

  test("runs full multi-round /discuss team collaboration, direct answer without team tag, budget enforcement, thread inheritance, and team.beforeHandoff hook", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-team-ws-"));
    const rtLead = createScriptedRuntime("lead_rt");
    const rtDev = createScriptedRuntime("dev_rt");
    const rtQa = createScriptedRuntime("qa_rt");
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-team" });
    kernel.runtimes.register(rtLead.provider);
    kernel.runtimes.register(rtDev.provider);
    kernel.runtimes.register(rtQa.provider);

    let vetoQa = false;
    let rewritePrefix = "";
    const hookLog: Array<{ fromAgentId: string; toHandle: string; prompt: string }> = [];
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-team-hook",
          name: "Test Team Hook",
          version: "1.0.0",
          permissions: ["orchestrator:intercept"],
        },
        setup(ctx) {
          ctx.hooks.use("team.beforeHandoff", (payload, control) => {
            const p = payload as {
              fromAgentId: string;
              toHandle: string;
              prompt: string;
            };
            hookLog.push({
              fromAgentId: p.fromAgentId,
              toHandle: p.toHandle,
              prompt: p.prompt,
            });
            if (vetoQa && p.toHandle === "qa") {
              control.abort("QA handoff vetoed by policy");
            }
            if (rewritePrefix) {
              return { ...p, prompt: `${rewritePrefix}${p.prompt}` };
            }
            return p;
          });
        },
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-team",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: wsDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "team-room",
      });
      const lead = kernel.chat.createAgent({
        orgId: org.id,
        kind: "lead_rt",
        name: "Leader",
        handle: "lead",
        description: "Coordinates team work",
        configWorkspaceId: ws.id,
      });
      const dev = kernel.chat.createAgent({
        orgId: org.id,
        kind: "dev_rt",
        name: "Developer",
        handle: "dev",
        description: "Implements code",
        configWorkspaceId: ws.id,
      });
      const qa = kernel.chat.createAgent({
        orgId: org.id,
        kind: "qa_rt",
        name: "QA",
        handle: "qa",
        description: "Tests changes",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: lead.id },
        { agentId: dev.id },
        { agentId: qa.id },
      ]);
      const authHdr = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // 1. Validate /discuss error handling via HTTP (requires >= 2 unique agents and non-empty prompt)
      const badOne = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers: authHdr,
          body: JSON.stringify({ body: "/discuss @lead only one agent" }),
        },
      );
      expect(badOne.status).toBe(400);

      const badEmpty = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers: authHdr,
          body: JSON.stringify({ body: "/discuss @lead @dev" }),
        },
      );
      expect(badEmpty.status).toBe(400);

      const badUnknown = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers: authHdr,
          body: JSON.stringify({ body: "/discuss @lead @ghost check this" }),
        },
      );
      expect(badUnknown.status).toBe(400);

      // 2. Direct leader answer (no handoffs) omits metadata.team on persisted message
      const directRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers: authHdr,
          body: JSON.stringify({ body: "/discuss @lead @dev Simple question" }),
        },
      );
      expect(directRes.status).toBe(201);
      const tDirect = await rtLead.waitForTurn(0);
      expect(tDirect.context).toContain("AgentX team collaboration protocol");
      expect(tDirect.context).toContain("@dev (Developer): Implements code");
      tDirect.resolveTurn("completed", "Direct answer without delegation.");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(rtDev.turns).toHaveLength(0);
      const msgsAfterDirect = kernel.chat.listMessages("channel", ch.id);
      const directReply = msgsAfterDirect.find(
        (m) => m.body === "Direct answer without delegation.",
      );
      expect(directReply?.metadata?.team).toBeUndefined();

      // 3. Full multi-agent team round + team.beforeHandoff prompt rewrite + active-runs/input-request team metadata
      rewritePrefix = "[HOOKED] ";
      const runStartedTeams: Array<{ agentId: string; team?: TeamMetadata }> = [];
      const unsubStarted = kernel.engine.events.subscribe("run.started", "team-started", (raw) => {
        const p = raw as { agentId: string; team?: TeamMetadata };
        runStartedTeams.push({ agentId: p.agentId, team: p.team });
      });

      const fullRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers: authHdr,
          body: JSON.stringify({ body: "/discuss @lead @dev @qa Design plugin API" }),
        },
      );
      expect(fullRes.status).toBe(201);

      // Turn 1: Leader delegates to @dev and @qa
      const tLead1 = await rtLead.waitForTurn(1);
      tLead1.resolveTurn("completed", "@dev Draft TypeScript interfaces\n@qa Prepare edge cases");

      // Worker 1 (@dev) receives hooked prompt and exposes team metadata in active-runs & input-requests!
      const tDev1 = await rtDev.waitForTurn(0);
      expect(tDev1.prompt).toBe("[HOOKED] Draft TypeScript interfaces");
      expect(tDev1.context).toContain("Team leader: @lead (Leader)");
      tDev1.emitInputRequest("Use Zod v4?");
      await Bun.sleep(15);

      const activeSnap = kernel.orchestrator.listActiveRuns("channel", ch.id);
      expect(activeSnap).toHaveLength(1);
      expect(activeSnap[0]?.team?.phase).toBe("discussion");
      expect(activeSnap[0]?.team?.turn).toBe(1);
      expect(activeSnap[0]?.team?.leaderAgentId).toBe(lead.id);

      const reqSnap = kernel.orchestrator.listPendingInputRequests("channel", ch.id);
      expect(reqSnap).toHaveLength(1);
      expect(reqSnap[0]?.team?.phase).toBe("discussion");
      await kernel.orchestrator.respondToInputRequest(
        "channel",
        ch.id,
        reqSnap[0]?.questionId ?? "",
        "approve",
      );
      tDev1.resolveTurn("completed", "Interfaces drafted cleanly.");

      // Worker 2 (@qa) runs next in same batch
      const tQa1 = await rtQa.waitForTurn(0);
      expect(tQa1.prompt).toBe("[HOOKED] Prepare edge cases");
      tQa1.resolveTurn("completed", "Edge cases covered.");

      // Leader Decision Turn receives transcript and concludes without further handoffs -> tagged phase: "summary"
      const tLeadDecision = await rtLead.waitForTurn(2);
      expect(tLeadDecision.prompt).toContain("Interfaces drafted cleanly.");
      expect(tLeadDecision.prompt).toContain("Edge cases covered.");
      tLeadDecision.resolveTurn("completed", "Final synthesis: interfaces + edge cases approved.");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      unsubStarted();

      const allMsgs = kernel.chat.listMessages("channel", ch.id);
      const lead1Msg = allMsgs.find((m) => m.body.includes("@dev Draft TypeScript interfaces"));
      const dev1Msg = allMsgs.find((m) => m.body === "Interfaces drafted cleanly.");
      const finalMsg = allMsgs.find(
        (m) => m.body === "Final synthesis: interfaces + edge cases approved.",
      );
      expect((lead1Msg?.metadata?.team as TeamMetadata | undefined)?.phase).toBe("leader");
      expect((dev1Msg?.metadata?.team as TeamMetadata | undefined)?.phase).toBe("discussion");
      expect((dev1Msg?.metadata?.team as TeamMetadata | undefined)?.sourceMessageId).toBe(
        lead1Msg?.id,
      );
      expect((finalMsg?.metadata?.team as TeamMetadata | undefined)?.phase).toBe("summary");
      expect(rtLead.turns).toHaveLength(3); // No extra forced summary turn!
      expect(
        runStartedTeams.some((r) => r.agentId === dev.id && r.team?.phase === "discussion"),
      ).toBe(true);

      // 4. Channel settings budget API + validation + forced summary on batch budget reached + Thread inheritance
      const badSettings = await kernel.httpApp.request(`/api/core/channels/${ch.id}/settings`, {
        method: "PATCH",
        headers: authHdr,
        body: JSON.stringify({ teamMaxBatches: 5, teamMaxRuns: 3 }),
      });
      expect(badSettings.status).toBe(400);

      const okSettings = await kernel.httpApp.request(`/api/core/channels/${ch.id}/settings`, {
        method: "PATCH",
        headers: authHdr,
        body: JSON.stringify({ teamMaxBatches: 1, teamMaxRuns: 4 }),
      });
      expect(okSettings.status).toBe(200);
      const updatedCh = (await okSettings.json()) as {
        settings: { teamMaxBatches: number; teamMaxRuns: number };
      };
      expect(updatedCh.settings).toEqual({ teamMaxBatches: 1, teamMaxRuns: 4 });

      // Create a Thread under `ch` -> MUST inherit teamMaxBatches=1, teamMaxRuns=4!
      const thread = kernel.chat.createThread({
        orgId: org.id,
        projectId: prj.id,
        channelId: ch.id,
        title: "Budget thread",
        createdBy: user.id,
      });
      rewritePrefix = "";
      vetoQa = true; // Also test vetoing @qa handoff without crashing or consuming budget!

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "thread",
        conversationId: thread.id,
        senderId: user.id,
        body: "/discuss @lead @dev @qa Keep iterating",
      });
      const tl0 = await rtLead.waitForTurn(3);
      tl0.resolveTurn("completed", "@dev Round 1 work\n@qa Should be vetoed");

      const td0 = await rtDev.waitForTurn(1);
      td0.resolveTurn("completed", "Round 1 dev output");
      // @qa was vetoed -> rtQa must still only have 1 prior turn!
      const tlDec = await rtLead.waitForTurn(4);
      expect(rtQa.turns).toHaveLength(1);
      // Leader tries to hand off again, exceeding teamMaxBatches=1 -> triggers forced summary!
      tlDec.resolveTurn("completed", "@dev Round 2 should hit batch budget");

      const tlSummary = await rtLead.waitForTurn(5);
      expect(tlSummary.prompt).toContain("Stop reason: team batch budget reached");
      expect(tlSummary.context).toContain("Produce the final answer for the user now.");
      tlSummary.resolveTurn("completed", "Forced budget summary.");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(rtDev.turns).toHaveLength(2); // Round 2 dev was NEVER executed!

      const thrMsgs = kernel.chat.listMessages("thread", thread.id);
      const forcedSum = thrMsgs.find((m) => m.body === "Forced budget summary.");
      expect((forcedSum?.metadata?.team as TeamMetadata | undefined)?.phase).toBe("summary");
      expect(hookLog.length).toBeGreaterThanOrEqual(4);
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("enforces cancellation isolation, slot serialization without overwriting active runs, queue preservation, and clean shutdown mid-team", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-team-cancel-ws-"));
    const rtLead = createScriptedRuntime("lead_rt");
    const rtDev = createScriptedRuntime("dev_rt");
    const rtQa = createScriptedRuntime("qa_rt");
    const rtSolo = createScriptedRuntime("solo_rt");
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-team-c" });
    kernel.runtimes.register(rtLead.provider);
    kernel.runtimes.register(rtDev.provider);
    kernel.runtimes.register(rtQa.provider);
    kernel.runtimes.register(rtSolo.provider);

    try {
      await kernel.start();
      const { user, org } = await kernel.auth.setupAdmin({
        setupToken: "tok-team-c",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: wsDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const lead = kernel.chat.createAgent({
        orgId: org.id,
        kind: "lead_rt",
        name: "Lead",
        handle: "lead",
        configWorkspaceId: ws.id,
      });
      const dev = kernel.chat.createAgent({
        orgId: org.id,
        kind: "dev_rt",
        name: "Dev",
        handle: "dev",
        configWorkspaceId: ws.id,
      });
      const qa = kernel.chat.createAgent({
        orgId: org.id,
        kind: "qa_rt",
        name: "QA",
        handle: "qa",
        configWorkspaceId: ws.id,
      });
      const solo = kernel.chat.createAgent({
        orgId: org.id,
        kind: "solo_rt",
        name: "Solo",
        handle: "solo",
        configWorkspaceId: ws.id,
      });

      // 1. Multi-agent cancel isolation: canceling unrelated @solo OR canceling single worker @dev
      // MUST NOT abort the whole team; @qa and Leader Decision still complete!
      const chIso = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "iso",
      });
      kernel.chat.setConversationMembers("channel", chIso.id, [
        { agentId: lead.id },
        { agentId: dev.id },
        { agentId: qa.id },
        { agentId: solo.id },
      ]);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chIso.id,
        senderId: user.id,
        body: "@solo Independent solo task",
      });
      await rtSolo.waitForTurn(0);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chIso.id,
        senderId: user.id,
        body: "/discuss @lead @dev @qa Team while solo runs",
      });
      const tL0 = await rtLead.waitForTurn(0);

      // Cancel ONLY @solo -> Team MUST continue undisturbed!
      expect(await kernel.orchestrator.cancelRun("channel", chIso.id, solo.id)).toBe(1);
      tL0.resolveTurn("completed", "@dev Task for dev\n@qa Task for qa");

      // Cancel ONLY @dev during batch -> @qa and Leader Decision MUST still execute!
      await rtDev.waitForTurn(0);
      expect(await kernel.orchestrator.cancelRun("channel", chIso.id, dev.id)).toBe(1);

      const tQ0 = await rtQa.waitForTurn(0);
      tQ0.resolveTurn("completed", "QA finished cleanly.");

      const tLDec = await rtLead.waitForTurn(1);
      expect(tLDec.prompt).toContain("QA finished cleanly.");
      tLDec.resolveTurn("completed", "Team finished despite dev cancel.");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 2. Whole-conversation cancelRun() during worker immediately aborts Team (NO next worker, NO summary!)
      const chAllCancel = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "all-cancel",
      });
      kernel.chat.setConversationMembers("channel", chAllCancel.id, [
        { agentId: lead.id },
        { agentId: dev.id },
        { agentId: qa.id },
      ]);
      const devStartBefore = rtDev.turns.length;
      const qaStartBefore = rtQa.turns.length;
      const leadStartBefore = rtLead.turns.length;

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chAllCancel.id,
        senderId: user.id,
        body: "/discuss @lead @dev @qa Abort whole team",
      });
      const tLA = await rtLead.waitForTurn(leadStartBefore);
      tLA.resolveTurn("completed", "@dev Work 1\n@qa Work 2");
      await rtDev.waitForTurn(devStartBefore);

      expect(await kernel.orchestrator.cancelRun("channel", chAllCancel.id)).toBe(1);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(rtQa.turns).toHaveLength(qaStartBefore); // QA NEVER started!
      expect(rtLead.turns).toHaveLength(leadStartBefore + 1); // Decision/Summary NEVER started!

      // 3. Slot serialization & queue safety: normal run M1 active on @lead when /discuss arrives,
      // and normal M2 arrives while Team Leader Turn 1 is active -> zero activeRuns overwrite & all complete!
      const chSlot = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "slot-safe",
      });
      kernel.chat.setConversationMembers("channel", chSlot.id, [
        { agentId: lead.id },
        { agentId: dev.id },
      ]);

      const leadSlotStart = rtLead.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSlot.id,
        senderId: user.id,
        body: "@lead M1 normal task",
      });
      const tM1 = await rtLead.waitForTurn(leadSlotStart);

      // /discuss arrives while M1 is active on @lead -> MUST wait, NOT clobber M1!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSlot.id,
        senderId: user.id,
        body: "/discuss @lead @dev Slot safe team",
      });
      await Bun.sleep(20);
      expect(rtLead.turns).toHaveLength(leadSlotStart + 1);

      // Finish M1 -> Team Leader Turn 1 starts cleanly!
      tM1.resolveTurn("completed", "M1 done");
      const tTeamLead = await rtLead.waitForTurn(leadSlotStart + 1);
      expect(tTeamLead.context).toContain("AgentX team collaboration protocol");

      // Normal M2 arrives while Team Leader Turn 1 is active -> queues safely!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSlot.id,
        senderId: user.id,
        body: "@lead M2 queued during team",
      });
      expect(kernel.orchestrator.listQueuedPrompts("channel", chSlot.id)).toHaveLength(1);

      tTeamLead.resolveTurn("completed", "Quick direct team answer");
      // M2 MUST automatically dispatch after Team releases @lead!
      const tM2 = await rtLead.waitForTurn(leadSlotStart + 2);
      expect(tM2.prompt).toBe("@lead M2 queued during team");
      tM2.resolveTurn("completed", "M2 done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 4. Shutdown mid-team cancels cleanly with no summary turn and no DB error!
      // First verify single-agent cancel on Leader during Decision stops Team cleanly WITHOUT forced summary!
      const chLeadCancel = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "lead-cancel",
      });
      kernel.chat.setConversationMembers("channel", chLeadCancel.id, [
        { agentId: lead.id },
        { agentId: dev.id },
      ]);
      const lcLeadStart = rtLead.turns.length;
      const lcDevStart = rtDev.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chLeadCancel.id,
        senderId: user.id,
        body: "/discuss @lead @dev Cancel leader on decision",
      });
      const tL1 = await rtLead.waitForTurn(lcLeadStart);
      tL1.resolveTurn("completed", "@dev Do worker step");
      const tD1 = await rtDev.waitForTurn(lcDevStart);
      tD1.resolveTurn("completed", "Worker done");
      await rtLead.waitForTurn(lcLeadStart + 1);
      expect(await kernel.orchestrator.cancelRun("channel", chLeadCancel.id, lead.id)).toBe(1);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(rtLead.turns).toHaveLength(lcLeadStart + 2); // No forced summary after leader canceled!

      // Verify teamMaxRuns budget limit triggers forced summary with "team run budget reached"
      const chRunBudget = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "run-budget",
      });
      kernel.chat.updateChannelSettings(chRunBudget.id, { teamMaxBatches: 2, teamMaxRuns: 2 });
      kernel.chat.setConversationMembers("channel", chRunBudget.id, [
        { agentId: lead.id },
        { agentId: dev.id },
        { agentId: qa.id },
      ]);
      const rbLeadStart = rtLead.turns.length;
      const rbDevStart = rtDev.turns.length;
      const rbQaStart = rtQa.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chRunBudget.id,
        senderId: user.id,
        body: "/discuss @lead @dev @qa Tight run budget",
      });
      const tRBL = await rtLead.waitForTurn(rbLeadStart);
      tRBL.resolveTurn("completed", "@dev First worker\n@qa Exceeds maxRuns=2");
      const tRBD = await rtDev.waitForTurn(rbDevStart);
      tRBD.resolveTurn("completed", "Dev completed within budget");
      const tRBSum = await rtLead.waitForTurn(rbLeadStart + 1);
      expect(tRBSum.prompt).toContain("Stop reason: team run budget reached");
      expect(rtQa.turns).toHaveLength(rbQaStart); // @qa skipped due to maxRuns=2!
      tRBSum.resolveTurn("completed", "Run budget summary.");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // Verify cross-org PATCH /channels/:id/settings returns 403
      const now = Date.now();
      const outUserId = newId(IdPrefix.user);
      const outOrgId = newId(IdPrefix.org);
      const outHash = await Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });
      kernel.db.db
        .insert(users)
        .values({
          id: outUserId,
          username: "outsider",
          displayName: "Outsider",
          passwordHash: outHash,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      kernel.db.db
        .insert(organizations)
        .values({ id: outOrgId, name: "Other Org", createdAt: now, updatedAt: now })
        .run();
      kernel.db.db
        .insert(orgMembers)
        .values({ orgId: outOrgId, userId: outUserId, role: "owner", createdAt: now })
        .run();
      const outsider = await kernel.auth.login("outsider", "password123");
      const forbiddenRes = await kernel.httpApp.request(
        `/api/core/channels/${chRunBudget.id}/settings`,
        {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${outsider.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ teamMaxBatches: 2, teamMaxRuns: 4 }),
        },
      );
      expect(forbiddenRes.status).toBe(403);

      // 5. Shutdown mid-team cancels cleanly with no summary turn and no DB error!
      const chShut = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "shut-team",
      });
      kernel.chat.setConversationMembers("channel", chShut.id, [
        { agentId: lead.id },
        { agentId: dev.id },
      ]);
      const leadShutStart = rtLead.turns.length;
      const devShutStart = rtDev.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chShut.id,
        senderId: user.id,
        body: "/discuss @lead @dev Shutdown mid-team",
      });
      const tLS = await rtLead.waitForTurn(leadShutStart);
      tLS.resolveTurn("completed", "@dev Mid-shutdown worker");
      await rtDev.waitForTurn(devShutStart);

      await kernel.shutdown();
      expect(rtLead.turns).toHaveLength(leadShutStart + 1); // No summary turn after shutdown!
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
