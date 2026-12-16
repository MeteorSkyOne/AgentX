import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRuntimeProvider,
  AgentSessionHandle,
  RuntimeEvent,
  RuntimeInput,
} from "@agentx/protocol";
import { createKernel } from "../src/kernel.ts";
import {
  formatDiscussMessageBody,
  parseDiscussCommand,
  parseTeamHandoffs,
} from "../src/services/orchestrator-team-protocol.ts";

interface ControlledTurn {
  prompt: string;
  context?: string;
  workspacePath: string;
  resolveTurn: (outcome: "completed" | "failed" | "canceled", text?: string) => void;
}

function createInstrumentedRuntime(kind: string) {
  const turns: ControlledTurn[] = [];
  const startedWorkspaces: string[] = [];
  const waiters: Array<() => void> = [];
  let interruptCalls = 0;

  const waitForTurn = (index: number, timeoutMs = 2_000): Promise<ControlledTurn> => {
    const existing = turns[index];
    if (existing) return Promise.resolve(existing);
    return new Promise<ControlledTurn>((resolve, reject) => {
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
    displayName: `Instrumented ${kind}`,
    async startSession(opts) {
      startedWorkspaces.push(opts.workspacePath);
      const events: RuntimeEvent[] = [];
      let waiter: (() => void) | null = null;
      let done = false;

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

            const turn: ControlledTurn = {
              prompt: input.prompt,
              context: input.context,
              workspacePath: opts.workspacePath,
              resolveTurn: finish,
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
        async interrupt() {
          interruptCalls += 1;
        },
        currentSessionId: () => `${kind}-sess`,
        isAlive: () => !done,
        async close() {
          done = true;
          const w = waiter;
          waiter = null;
          w?.();
        },
        async respondToInputRequest() {},
      };
      return handle;
    },
  };

  return {
    provider,
    turns,
    startedWorkspaces,
    waitForTurn,
    getInterruptCalls: () => interruptCalls,
    resetInterruptCalls: () => {
      interruptCalls = 0;
    },
  };
}

function setupTeamEnv() {
  const wsOldDir = mkdtempSync(join(tmpdir(), "agentx-team-r1-old-"));
  const wsNewDir = mkdtempSync(join(tmpdir(), "agentx-team-r1-new-"));
  const rtLead = createInstrumentedRuntime("r1_lead");
  const rtDev = createInstrumentedRuntime("r1_dev");
  const rtExtra = createInstrumentedRuntime("r1_extra");

  const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-team-r1" });
  kernel.runtimes.register(rtLead.provider);
  kernel.runtimes.register(rtDev.provider);
  kernel.runtimes.register(rtExtra.provider);

  const authReady = kernel
    .start()
    .then(() =>
      kernel.auth.setupAdmin({
        setupToken: "tok-team-r1",
        username: "admin",
        password: "password123",
        displayName: "Admin",
      }),
    )
    .then(({ user, org, token }) => {
      const orgId = org.id;
      const wsOld = kernel.chat.createWorkspace({
        orgId,
        name: "old",
        path: wsOldDir,
        createdBy: user.id,
      });
      const wsNew = kernel.chat.createWorkspace({
        orgId,
        name: "new",
        path: wsNewDir,
        createdBy: user.id,
      });
      const project = kernel.chat.createProject({
        orgId,
        name: "Project",
        workspaceId: wsOld.id,
        createdBy: user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId,
        projectId: project.id,
        type: "text",
        name: "team-r1",
      });
      const lead = kernel.chat.createAgent({
        orgId,
        kind: "r1_lead",
        name: "Lead",
        handle: "lead",
        configWorkspaceId: wsOld.id,
        defaultWorkspaceId: wsOld.id,
      });
      const dev = kernel.chat.createAgent({
        orgId,
        kind: "r1_dev",
        name: "Dev",
        handle: "dev",
        configWorkspaceId: wsOld.id,
        defaultWorkspaceId: wsOld.id,
      });
      const extra = kernel.chat.createAgent({
        orgId,
        kind: "r1_extra",
        name: "Extra",
        handle: "extra",
        configWorkspaceId: wsOld.id,
        defaultWorkspaceId: wsOld.id,
      });
      kernel.chat.setConversationMembers("channel", channel.id, [
        { agentId: lead.id, runWorkspaceId: wsOld.id },
        { agentId: dev.id, runWorkspaceId: wsOld.id },
      ]);
      const headers = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      return {
        user,
        token,
        orgId,
        wsOld,
        wsNew,
        project,
        channel,
        lead,
        dev,
        extra,
        headers,
      };
    });

  return {
    wsOldDir,
    wsNewDir,
    rtLead,
    rtDev,
    rtExtra,
    kernel,
    authReady,
    cleanup: async () => {
      await kernel.shutdown();
      rmSync(wsOldDir, { recursive: true, force: true });
      rmSync(wsNewDir, { recursive: true, force: true });
    },
  };
}

describe("M2 Batch 3b R1 regressions (TDD)", () => {
  test("P1 #3 & P2 #2: nested code fences and multiline /discuss prompt preservation", () => {
    const makeMember = (id: string, handle: string) => ({
      agent: {
        id,
        orgId: "org_1",
        kind: "fake",
        name: handle,
        handle,
        description: "",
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
    const roster = [makeMember("agt_lead", "lead"), makeMember("agt_dev", "dev")];

    // 4-backtick outer fence containing 3-backtick block
    const nestedBackticks = ["````markdown", "```", "@dev example only", "```", "````"].join("\n");
    expect(parseTeamHandoffs(roster, "agt_lead", "m1", nestedBackticks)).toHaveLength(0);

    // Tilde outer fence containing backtick block
    const tildeWithBackticks = ["~~~markdown", "```", "@dev example only", "```", "~~~"].join("\n");
    expect(parseTeamHandoffs(roster, "agt_lead", "m2", tildeWithBackticks)).toHaveLength(0);

    // Unclosed fence
    const unclosed = ["````", "@dev inside unclosed fence"].join("\n");
    expect(parseTeamHandoffs(roster, "agt_lead", "m3", unclosed)).toHaveLength(0);

    // Closing fence with extra trailing info text must NOT close the fence
    const fakeClose = ["````", "```` not-a-close", "@dev still fenced", "````"].join("\n");
    expect(parseTeamHandoffs(roster, "agt_lead", "m4", fakeClose)).toHaveLength(0);

    // Real handoff after properly closed 4-backtick fence
    const closedThenReal = [
      "````markdown",
      "```",
      "@dev example only",
      "```",
      "````",
      "@dev real task after close",
    ].join("\n");
    const parsedReal = parseTeamHandoffs(roster, "agt_lead", "m5", closedThenReal);
    expect(parsedReal).toHaveLength(1);
    expect(parsedReal[0]?.prompt).toBe("real task after close");

    // Inline triple-backtick code span does NOT open a fence
    const inlineCodeThenReal = ["Use ```@dev inline``` as syntax.", "@dev real task"].join("\n");
    const parsedInline = parseTeamHandoffs(roster, "agt_lead", "m6", inlineCodeThenReal);
    expect(parsedInline).toHaveLength(1);
    expect(parsedInline[0]?.prompt).toBe("real task");

    // R2 P1 #2: CommonMark block-level code filtering (4-space fake close, list fence, 4-space code block)
    const fourSpaceFakeClose = ["```text", "    ```", "@dev example only", "```"].join("\n");
    expect(parseTeamHandoffs(roster, "agt_lead", "m7", fourSpaceFakeClose)).toHaveLength(0);

    const threeSpaceValidClose = ["```text", "   ```", "@dev real after 3-space close"].join("\n");
    const parsedThreeSpace = parseTeamHandoffs(roster, "agt_lead", "m8", threeSpaceValidClose);
    expect(parsedThreeSpace).toHaveLength(1);
    expect(parsedThreeSpace[0]?.prompt).toBe("real after 3-space close");

    const listFencedBlock = ["- ```text", "  @dev example inside list fence", "  ```"].join("\n");
    expect(parseTeamHandoffs(roster, "agt_lead", "m9", listFencedBlock)).toHaveLength(0);

    const orderedListFenced = ["1. ```text", "   @dev ordered list fence", "   ```"].join("\n");
    expect(parseTeamHandoffs(roster, "agt_lead", "m10", orderedListFenced)).toHaveLength(0);

    const fourSpaceIndentedCode = ["Intro paragraph.", "", "    @dev indented code block"].join(
      "\n",
    );
    expect(parseTeamHandoffs(roster, "agt_lead", "m11", fourSpaceIndentedCode)).toHaveLength(0);

    const twoSpaceRealHandoff = ["  @dev two-space real handoff"].join("\n");
    const parsedTwoSpace = parseTeamHandoffs(roster, "agt_lead", "m12", twoSpaceRealHandoff);
    expect(parsedTwoSpace).toHaveLength(1);
    expect(parsedTwoSpace[0]?.prompt).toBe("two-space real handoff");

    const listFenceThenReal = [
      "- ```text",
      "  @dev example inside list fence",
      "  ```",
      "@dev real after list fence",
    ].join("\n");
    const parsedListThenReal = parseTeamHandoffs(roster, "agt_lead", "m13", listFenceThenReal);
    expect(parsedListThenReal).toHaveLength(1);
    expect(parsedListThenReal[0]?.prompt).toBe("real after list fence");

    // R3 P1: escaped @, HTML entities, and multiline inline codespans must NOT trigger handoffs
    expect(parseTeamHandoffs(roster, "agt_lead", "m14", "\\@dev example only")).toHaveLength(0);
    expect(parseTeamHandoffs(roster, "agt_lead", "m15", "&#64;dev example only")).toHaveLength(0);
    expect(parseTeamHandoffs(roster, "agt_lead", "m16", "&#x40;dev example only")).toHaveLength(0);

    const multilineCodespan = ["Example: `start", "@dev example only", "end`"].join("\n");
    expect(parseTeamHandoffs(roster, "agt_lead", "m17", multilineCodespan)).toHaveLength(0);

    const multilineCodespanThenReal = [
      "Example: `start",
      "@dev example",
      "end`",
      "@dev real job",
    ].join("\n");
    const parsedAfterCodespan = parseTeamHandoffs(
      roster,
      "agt_lead",
      "m18",
      multilineCodespanThenReal,
    );
    expect(parsedAfterCodespan).toHaveLength(1);
    expect(parsedAfterCodespan[0]?.prompt).toBe("real job");

    // R3 P2: raw task text (underscores, escapes, double-backtick shell commands, links) preserved verbatim
    const rawTaskText = "Use file _name_ and value a\\*b; run ``echo `date` ``";
    const parsedRawTask = parseTeamHandoffs(roster, "agt_lead", "m19", `@dev ${rawTaskText}`);
    expect(parsedRawTask).toHaveLength(1);
    expect(parsedRawTask[0]?.prompt).toBe(rawTaskText);

    // Sentinel collision safety (raw text AND HTML-entity-decoded predictable token)
    const withSentinelText = ["AXHANDOFF0L0E", "@dev real after sentinel text"].join("\n");
    const parsedSentinelCollision = parseTeamHandoffs(roster, "agt_lead", "m20", withSentinelText);
    expect(parsedSentinelCollision).toHaveLength(1);
    expect(parsedSentinelCollision[0]?.prompt).toBe("real after sentinel text");

    const entityDecodedSentinel = ["```text", "@dev example only", "```", "&#65;XHANDOFF0L1E"].join(
      "\n",
    );
    expect(parseTeamHandoffs(roster, "agt_lead", "m21", entityDecodedSentinel)).toHaveLength(0);

    const entityDecodedThenReal = [
      "```text",
      "@dev example only",
      "```",
      "&#65;XHANDOFF0L1E",
      "@dev real job",
    ].join("\n");
    const parsedEntityThenReal = parseTeamHandoffs(
      roster,
      "agt_lead",
      "m22",
      entityDecodedThenReal,
    );
    expect(parsedEntityThenReal).toHaveLength(1);
    expect(parsedEntityThenReal[0]?.prompt).toBe("real job");

    // R2 P2 #2: /discuss targets only on command first line; next-line @decorator & leading code fence preserved
    const decoratorNextLine = ["/discuss @lead @dev", "@decorator", "def f():", "    pass"].join(
      "\n",
    );
    const parsedDec = parseDiscussCommand(decoratorNextLine);
    expect(parsedDec.isDiscuss).toBe(true);
    expect(parsedDec.targetHandles).toEqual(["lead", "dev"]);
    expect(parsedDec.prompt).toBe(["@decorator", "def f():", "    pass"].join("\n"));
    expect(formatDiscussMessageBody(roster, parsedDec.prompt, parsedDec.startsOnNewLine)).toBe(
      ["@lead @dev", "@decorator", "def f():", "    pass"].join("\n"),
    );

    const fenceNextLine = [
      "/discuss @lead @dev",
      "```python",
      "if foo:",
      "    print(1)",
      "```",
    ].join("\n");
    const parsedFence = parseDiscussCommand(fenceNextLine);
    expect(parsedFence.targetHandles).toEqual(["lead", "dev"]);
    expect(formatDiscussMessageBody(roster, parsedFence.prompt, parsedFence.startsOnNewLine)).toBe(
      ["@lead @dev", "```python", "if foo:", "    print(1)", "```"].join("\n"),
    );

    // P2 #2: multiline /discuss preserves newlines, Python indentation, and @decorators in body
    const multilineInput = [
      "/discuss @lead @dev review this code:",
      "```python",
      "@decorator",
      "if foo:",
      "    print(1)",
      "```",
    ].join("\n");
    const parsedDiscuss = parseDiscussCommand(multilineInput);
    expect(parsedDiscuss.isDiscuss).toBe(true);
    expect(parsedDiscuss.targetHandles).toEqual(["lead", "dev"]);
    expect(parsedDiscuss.prompt).toBe(
      ["review this code:", "```python", "@decorator", "if foo:", "    print(1)", "```"].join("\n"),
    );
    expect(formatDiscussMessageBody(roster, parsedDiscuss.prompt)).toBe(
      [
        "@lead @dev review this code:",
        "```python",
        "@decorator",
        "if foo:",
        "    print(1)",
        "```",
      ].join("\n"),
    );

    // Multiline starting right after newline with indentation
    const newlineFirst = "/discuss @lead @dev\n    if foo:\n        print(1)";
    const parsedNewlineFirst = parseDiscussCommand(newlineFirst);
    expect(parsedNewlineFirst.targetHandles).toEqual(["lead", "dev"]);
    expect(parsedNewlineFirst.prompt).toBe("    if foo:\n        print(1)");
  });

  test("P1 #1: concurrent /discuss and ordinary message never overwrite activeRuns or lose cancelability", async () => {
    const env = setupTeamEnv();
    try {
      const { channel, headers } = await env.authReady;
      const startedRunIds: string[] = [];
      env.kernel.engine.events.subscribe("run.started", "test-r1", (ev) => {
        const rec = ev as { runId: string };
        startedRunIds.push(rec.runId);
      });

      const submit = (body: string) =>
        env.kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ body }),
        });

      const firstPromise = submit("/discuss @lead @dev Team task");
      await Promise.resolve();
      await Promise.resolve();
      const [res1, res2] = await Promise.all([firstPromise, submit("@lead ordinary")]);
      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);

      const t0 = await env.rtLead.waitForTurn(0);
      await Bun.sleep(20);

      // Strictly 1 run started simultaneously; the other must be queued (never overlapping!)
      expect(env.rtLead.turns).toHaveLength(1);
      expect(startedRunIds).toHaveLength(1);
      expect(env.kernel.orchestrator.listActiveRuns("channel", channel.id)).toHaveLength(1);
      expect(env.kernel.orchestrator.listQueuedPrompts("channel", channel.id)).toHaveLength(1);

      // Finish turn 0 -> queued ordinary run starts cleanly and remains cancelable
      t0.resolveTurn("completed", "Direct answer");
      await env.rtLead.waitForTurn(1);
      expect(env.kernel.orchestrator.listActiveRuns("channel", channel.id)).toHaveLength(1);

      const cancelRes = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/cancel`,
        { method: "POST", headers, body: JSON.stringify({}) },
      );
      expect(cancelRes.status).toBe(200);
      const cancelJson = (await cancelRes.json()) as { canceled: number };
      expect(cancelJson.canceled).toBe(1);
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(env.kernel.orchestrator.listActiveRuns("channel", channel.id)).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  test("P1 #2: removed members are skipped, leader removal stops team, workspace rebinding applies after slot wait, and thread changes take effect", async () => {
    const env = setupTeamEnv();
    try {
      const { channel, lead, dev, extra, wsOld, wsNew, headers } = await env.authReady;
      const { wsNewDir } = env;

      // Scenario A: Remove worker (dev) and add new member (extra) while Leader is running
      const resA = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: "/discuss @lead @dev Team task A" }),
        },
      );
      expect(resA.status).toBe(201);
      const leadTurnA = await env.rtLead.waitForTurn(0);

      const updateMembersA = await env.kernel.httpApp.request(
        `/api/core/channels/${channel.id}/members`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            members: [
              { agentId: lead.id, runWorkspaceId: wsOld.id },
              { agentId: extra.id, runWorkspaceId: wsOld.id },
            ],
          }),
        },
      );
      expect(updateMembersA.status).toBe(200);

      leadTurnA.resolveTurn("completed", "@dev handle my data\n@extra newly added must not join");
      // Forced summary on Lead (since requested worker was removed) completes the session
      const leadSummaryA = await env.rtLead.waitForTurn(1);
      leadSummaryA.resolveTurn("completed", "Summary without removed dev");
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(env.rtDev.turns).toHaveLength(0);
      expect(env.rtExtra.turns).toHaveLength(0);

      // Restore [lead, dev] with wsOld
      await env.kernel.httpApp.request(`/api/core/channels/${channel.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          members: [
            { agentId: lead.id, runWorkspaceId: wsOld.id },
            { agentId: dev.id, runWorkspaceId: wsOld.id },
          ],
        }),
      });

      // Scenario B: Worker waits for busy ordinary turn while its workspace is rebound to wsNew
      await env.kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "@dev busy in old ws" }),
      });
      const devBusyTurn = await env.rtDev.waitForTurn(0);
      expect(devBusyTurn.workspacePath).toBe(env.wsOldDir);

      await env.kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "/discuss @lead @dev Team task B" }),
      });
      const leadTurnB = await env.rtLead.waitForTurn(2);
      leadTurnB.resolveTurn("completed", "@dev work in fresh workspace");
      // Allow Team step to enter slotWaiters for dev
      await Bun.sleep(25);

      // Rebind dev to wsNew while waiting for slot
      const rebindRes = await env.kernel.httpApp.request(
        `/api/core/channels/${channel.id}/members`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            members: [
              { agentId: lead.id, runWorkspaceId: wsOld.id },
              { agentId: dev.id, runWorkspaceId: wsNew.id },
            ],
          }),
        },
      );
      expect(rebindRes.status).toBe(200);

      devBusyTurn.resolveTurn("completed", "done in old ws");
      const devTeamTurnB = await env.rtDev.waitForTurn(1);
      expect(devTeamTurnB.workspacePath).toBe(wsNewDir);

      // Scenario C: Remove Leader while Worker is running -> Leader must NOT run Decision or Summary
      const removeLeadRes = await env.kernel.httpApp.request(
        `/api/core/channels/${channel.id}/members`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            members: [{ agentId: dev.id, runWorkspaceId: wsNew.id }],
          }),
        },
      );
      expect(removeLeadRes.status).toBe(200);

      devTeamTurnB.resolveTurn("completed", "worker done");
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      // Leader stays at 3 turns total (turn 0, summary 1, turn 2) — NO decision or summary turn!
      expect(env.rtLead.turns).toHaveLength(3);

      // Scenario D: Thread explicit member removal while Thread Team Leader is running
      await env.kernel.httpApp.request(`/api/core/channels/${channel.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          members: [
            { agentId: lead.id, runWorkspaceId: wsOld.id },
            { agentId: dev.id, runWorkspaceId: wsOld.id },
          ],
        }),
      });
      const forum = env.kernel.chat.createChannel({
        orgId: channel.orgId,
        projectId: channel.projectId,
        type: "forum",
        name: "team-forum",
      });
      env.kernel.chat.setConversationMembers("channel", forum.id, [
        { agentId: lead.id, runWorkspaceId: wsOld.id },
        { agentId: dev.id, runWorkspaceId: wsOld.id },
      ]);
      const thrRes = await env.kernel.httpApp.request(`/api/core/channels/${forum.id}/threads`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Thread R1" }),
      });
      expect(thrRes.status).toBe(201);
      const thread = (await thrRes.json()) as { id: string };

      await env.kernel.httpApp.request(`/api/core/conversations/thread/${thread.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "/discuss @lead @dev Thread task" }),
      });
      const leadThreadTurn = await env.rtLead.waitForTurn(3);
      const updateThreadMembers = await env.kernel.httpApp.request(
        `/api/core/threads/${thread.id}/members`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            members: [{ agentId: lead.id, runWorkspaceId: wsOld.id }],
          }),
        },
      );
      expect(updateThreadMembers.status).toBe(200);

      leadThreadTurn.resolveTurn("completed", "@dev thread secret");
      const leadThreadSummary = await env.rtLead.waitForTurn(4);
      leadThreadSummary.resolveTurn("completed", "Thread summary without dev");
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(env.rtDev.turns).toHaveLength(2);

      // Scenario E: Worker removed WHILE waiting for its busy slot -> skipped on wake
      await env.kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "@dev occupy slot before removal" }),
      });
      const devBusyTurnE = await env.rtDev.waitForTurn(2);
      await env.kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "/discuss @lead @dev Team task E" }),
      });
      const leadTurnE = await env.rtLead.waitForTurn(5);
      leadTurnE.resolveTurn("completed", "@dev secret while dev busy");
      await Bun.sleep(25);
      // Remove dev while dev's Team step is waiting in slotWaiters
      const removeDevWhileWaiting = await env.kernel.httpApp.request(
        `/api/core/channels/${channel.id}/members`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            members: [{ agentId: lead.id, runWorkspaceId: wsOld.id }],
          }),
        },
      );
      expect(removeDevWhileWaiting.status).toBe(200);
      devBusyTurnE.resolveTurn("completed", "dev ordinary finished");
      const leadDecisionE = await env.rtLead.waitForTurn(6);
      leadDecisionE.resolveTurn("completed", "Final answer after dev skipped");
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      // Dev only ran its ordinary turn (#2) and NEVER ran the Team handoff!
      expect(env.rtDev.turns).toHaveLength(3);
    } finally {
      await env.cleanup();
    }
  });

  test("P2 #1 & P2 #2: whole-conversation cancel calls interrupt() once, and multiline /discuss persists exact formatting", async () => {
    const env = setupTeamEnv();
    try {
      const { channel, lead, headers } = await env.authReady;

      // Single-agent cancel -> interrupt() called once
      env.rtLead.resetInterruptCalls();
      await env.kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "/discuss @lead @dev Cancel single test" }),
      });
      await env.rtLead.waitForTurn(0);
      const cancelSingle = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/cancel`,
        { method: "POST", headers, body: JSON.stringify({ agentId: lead.id }) },
      );
      expect(cancelSingle.status).toBe(200);
      expect(((await cancelSingle.json()) as { canceled: number }).canceled).toBe(1);
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(env.rtLead.getInterruptCalls()).toBe(1);

      // Whole-conversation cancel during /discuss -> interrupt() still called strictly ONCE
      env.rtLead.resetInterruptCalls();
      const multilineDiscuss = [
        "/discuss @lead @dev review this code:",
        "```python",
        "if foo:",
        "    print(1)",
        "```",
      ].join("\n");
      const sendMulti = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: multilineDiscuss }),
        },
      );
      expect(sendMulti.status).toBe(201);
      const savedMsg = (await sendMulti.json()) as { body: string };
      const expectedBody = [
        "@lead @dev review this code:",
        "```python",
        "if foo:",
        "    print(1)",
        "```",
      ].join("\n");
      expect(savedMsg.body).toBe(expectedBody);

      const leadMultiTurn = await env.rtLead.waitForTurn(1);
      expect(leadMultiTurn.prompt).toBe(expectedBody);

      const cancelWhole = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/cancel`,
        { method: "POST", headers, body: JSON.stringify({}) },
      );
      expect(cancelWhole.status).toBe(200);
      expect(((await cancelWhole.json()) as { canceled: number }).canceled).toBe(1);
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(env.rtLead.getInterruptCalls()).toBe(1);

      // R2 P2 #2 via HTTP: /discuss with next-line @decorator and next-line code fence
      const decHttp = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            body: ["/discuss @lead @dev", "@decorator", "def f():", "    pass"].join("\n"),
          }),
        },
      );
      expect(decHttp.status).toBe(201);
      const decSaved = (await decHttp.json()) as { body: string };
      expect(decSaved.body).toBe(["@lead @dev", "@decorator", "def f():", "    pass"].join("\n"));
      const decTurn = await env.rtLead.waitForTurn(2);
      expect(decTurn.prompt).toBe(["@lead @dev", "@decorator", "def f():", "    pass"].join("\n"));
      decTurn.resolveTurn("completed", "Reviewed decorator");
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  test("R2 P1 #1 & P2 #1: leader removal while worker waits stops dispatch, and removed worker reclaims budget for next handoff", async () => {
    const env = setupTeamEnv();
    try {
      const { channel, lead, dev, extra, wsOld, headers } = await env.authReady;

      // Part 1 (R2 P1 #1): Leader removed WHILE worker (dev) is waiting for its busy slot -> dev must NOT run Team step
      await env.kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "@dev busy before leader removed" }),
      });
      const devBusy = await env.rtDev.waitForTurn(0);

      const discuss1 = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: "/discuss @lead @dev Team task leader removed" }),
        },
      );
      expect(discuss1.status).toBe(201);
      const lead1 = await env.rtLead.waitForTurn(0);
      lead1.resolveTurn("completed", "@dev delegated while busy");
      await Bun.sleep(25);

      // Remove Leader while dev is still waiting for its busy slot
      const rmLead = await env.kernel.httpApp.request(`/api/core/channels/${channel.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          members: [{ agentId: dev.id, runWorkspaceId: wsOld.id }],
        }),
      });
      expect(rmLead.status).toBe(200);

      devBusy.resolveTurn("completed", "ordinary finished");
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      // Dev ONLY ran ordinary turn #0; Team Worker turn NEVER started, nor Leader Decision!
      expect(env.rtDev.turns).toHaveLength(1);
      expect(env.rtLead.turns).toHaveLength(1);

      // Part 2 (R2 P2 #1): teamMaxBatches=2, teamMaxRuns=2; Leader delegates to @dev and @extra.
      // Dev is removed WHILE waiting for its busy slot -> reclaimed run budget MUST run @extra (then forced summary)!
      await env.kernel.httpApp.request(`/api/core/channels/${channel.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          members: [
            { agentId: lead.id, runWorkspaceId: wsOld.id },
            { agentId: dev.id, runWorkspaceId: wsOld.id },
            { agentId: extra.id, runWorkspaceId: wsOld.id },
          ],
        }),
      });
      const patchBudget = await env.kernel.httpApp.request(
        `/api/core/channels/${channel.id}/settings`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ teamMaxBatches: 2, teamMaxRuns: 2 }),
        },
      );
      expect(patchBudget.status).toBe(200);

      await env.kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "@dev busy before reclaim" }),
      });
      const devBusy2 = await env.rtDev.waitForTurn(1);

      const discuss2 = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: "/discuss @lead @dev @extra Reclaim budget test" }),
        },
      );
      expect(discuss2.status).toBe(201);
      const lead2 = await env.rtLead.waitForTurn(1);
      lead2.resolveTurn("completed", "@dev task A\n@extra task B");
      await Bun.sleep(25);

      // Remove dev while waiting for its slot
      const rmDev = await env.kernel.httpApp.request(`/api/core/channels/${channel.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          members: [
            { agentId: lead.id, runWorkspaceId: wsOld.id },
            { agentId: extra.id, runWorkspaceId: wsOld.id },
          ],
        }),
      });
      expect(rmDev.status).toBe(200);

      devBusy2.resolveTurn("completed", "ordinary 2 finished");
      // Reclaimed budget must dispatch @extra for task B!
      const extraTurn = await env.rtExtra.waitForTurn(0);
      expect(extraTurn.prompt).toBe("task B");
      extraTurn.resolveTurn("completed", "extra completed task B");

      // Now runsUsed === 2 === teamMaxRuns -> Forced Summary on Leader (NOT Decision!)
      const leadForcedSummary = await env.rtLead.waitForTurn(2);
      expect(leadForcedSummary.prompt).toContain("Stop reason: team run budget reached");
      leadForcedSummary.resolveTurn("completed", "Forced summary with extra result");
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(env.rtDev.turns).toHaveLength(2);
      expect(env.rtExtra.turns).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test("R3 P1 & P2 via Kernel: escaped @, HTML entity, and multiline codespan never dispatch Worker, and real handoff preserves raw task text verbatim", async () => {
    const env = setupTeamEnv();
    try {
      const { channel, headers } = await env.authReady;
      const nonHandoffOutputs = [
        "\\@dev example only",
        "&#64;dev example only",
        "Example: `start\n@dev example only\nend`",
      ];

      for (let i = 0; i < nonHandoffOutputs.length; i += 1) {
        const res = await env.kernel.httpApp.request(
          `/api/core/conversations/channel/${channel.id}/messages`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ body: `/discuss @lead @dev Non-handoff check ${i}` }),
          },
        );
        expect(res.status).toBe(201);
        const leadTurn = await env.rtLead.waitForTurn(i);
        leadTurn.resolveTurn("completed", nonHandoffOutputs[i]);
        expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
        expect(env.rtDev.turns).toHaveLength(0);
      }

      // Real handoff preserves raw Markdown/shell characters verbatim and ignores preceding multiline codespan
      const rawTask = "Use file _name_ and value a\\*b; run ``echo `date` ``";
      const realRes = await env.kernel.httpApp.request(
        `/api/core/conversations/channel/${channel.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: "/discuss @lead @dev Raw prompt check" }),
        },
      );
      expect(realRes.status).toBe(201);
      const leadReal = await env.rtLead.waitForTurn(3);
      leadReal.resolveTurn("completed", `Example: \`start\n@dev example\nend\`\n@dev ${rawTask}`);
      const devTurn = await env.rtDev.waitForTurn(0);
      expect(devTurn.prompt).toBe(rawTask);
      devTurn.resolveTurn("completed", "Done raw");
      const leadSummary = await env.rtLead.waitForTurn(4);
      leadSummary.resolveTurn("completed", "All done");
      expect(await env.kernel.orchestrator.waitForIdle(2_000)).toBe(true);
    } finally {
      await env.cleanup();
    }
  });
});
