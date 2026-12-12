import { HookAbortedError, type PluginEngine } from "@agentx/core";
import { IdPrefix, type Message, newId, type TeamMetadata } from "@agentx/protocol";
import type { ResolvedConversationMember } from "./chat-records.ts";
import {
  buildTeamLeaderDecisionPrompt,
  buildTeamProtocolContext,
  buildTeamSummaryPrompt,
  formatTeamTranscript,
  makeTeamMetadata,
  parseTeamHandoffs,
  type TeamBeforeHandoffPayload,
  type TeamBudget,
  type TeamTranscriptEntry,
} from "./orchestrator-team-protocol.ts";

export interface TeamTurnResult {
  status: "completed" | "canceled" | "failed" | "skipped_removed" | "skipped_leader_removed";
  messageId?: string;
  body: string;
}

export interface TeamStepRequest {
  rootMessage: Message;
  member: ResolvedConversationMember;
  resolveMember: () => ResolvedConversationMember | null;
  isLeaderActive?: () => boolean;
  prompt: string;
  runtimeContext: string;
  team?: TeamMetadata;
  resolveCompletionTeam?: (body: string) => TeamMetadata | undefined;
  signal: AbortSignal;
}

export interface TeamSessionDeps {
  engine: PluginEngine;
  isShuttingDown: () => boolean;
  resolveMember: (agentId: string) => ResolvedConversationMember | null;
  executeStep: (req: TeamStepRequest) => Promise<TeamTurnResult>;
}

/**
 * Coordinates a multi-agent Team discussion session (Leader Turn 1 -> Worker Batches ->
 * Leader Decision -> optional Forced Summary on budget exhaustion), honoring plugin
 * `team.beforeHandoff` hooks, strict cancellation isolation, and clean shutdown abort.
 */
export async function runTeamCollaborationSession(
  deps: TeamSessionDeps,
  params: {
    rootMessage: Message;
    roster: ResolvedConversationMember[];
    budget: TeamBudget;
    signal: AbortSignal;
  },
): Promise<void> {
  const { engine, isShuttingDown, resolveMember, executeStep } = deps;
  const { rootMessage, roster, budget, signal } = params;
  const leader = roster[0];
  if (!leader) return;
  if (signal.aborted || isShuttingDown()) return;

  const sessionId = newId(IdPrefix.team);
  let runsUsed = 0;
  let batchesUsed = 0;
  const transcript: TeamTranscriptEntry[] = [];

  const appendTranscript = (member: ResolvedConversationMember, res: TeamTurnResult) => {
    if (res.status === "completed" && res.body.trim()) {
      transcript.push({
        handle: member.agent.handle,
        name: member.agent.name,
        body: res.body,
      });
    }
  };

  if (runsUsed >= budget.maxRuns) return;
  runsUsed += 1;

  const initialLeaderTeam = makeTeamMetadata({
    sessionId,
    rootMessageId: rootMessage.id,
    leaderAgentId: leader.agent.id,
    phase: "leader",
    turn: 1,
  });

  const initialResult = await executeStep({
    rootMessage,
    member: leader,
    resolveMember: () => resolveMember(leader.agent.id),
    prompt: rootMessage.body,
    runtimeContext: buildTeamProtocolContext({
      rootMessage,
      roster,
      leader,
      speaker: leader,
      budget,
      runsUsed,
      batchesUsed,
    }),
    resolveCompletionTeam: (body) =>
      parseTeamHandoffs(roster, leader.agent.id, "", body).length > 0
        ? initialLeaderTeam
        : undefined,
    signal,
  });
  appendTranscript(leader, initialResult);
  if (initialResult.status !== "completed" || signal.aborted || isShuttingDown()) {
    return;
  }

  let handoffs = parseTeamHandoffs(
    roster,
    leader.agent.id,
    initialResult.messageId ?? rootMessage.id,
    initialResult.body,
  );
  if (handoffs.length === 0) return;

  let stopReason = "no new team handoffs";
  while (handoffs.length > 0) {
    if (signal.aborted || isShuttingDown()) return;
    if (!resolveMember(leader.agent.id)) return;
    if (batchesUsed >= budget.maxBatches) {
      stopReason = "team batch budget reached";
      break;
    }
    if (runsUsed >= budget.maxRuns) {
      stopReason = "team run budget reached";
      break;
    }

    const batchNumber = batchesUsed + 1;
    let batchStarted = false;
    let executedInBatch = 0;
    let vetoedCount = 0;
    let skippedRemovedCount = 0;
    let hitRunBudget = false;

    for (const handoff of handoffs) {
      if (signal.aborted || isShuttingDown()) return;
      if (!resolveMember(leader.agent.id)) return;
      if (runsUsed >= budget.maxRuns) {
        hitRunBudget = true;
        break;
      }

      const activeTarget = resolveMember(handoff.target.agent.id);
      if (!activeTarget) {
        skippedRemovedCount += 1;
        continue;
      }

      let effectivePrompt = handoff.prompt;
      try {
        const hooked = await engine.hooks.run<TeamBeforeHandoffPayload>("team.beforeHandoff", {
          orgId: rootMessage.orgId,
          conversationType: rootMessage.conversationType,
          conversationId: rootMessage.conversationId,
          teamSessionId: sessionId,
          rootMessageId: rootMessage.id,
          leaderAgentId: leader.agent.id,
          fromAgentId: leader.agent.id,
          toAgentId: activeTarget.agent.id,
          toHandle: activeTarget.agent.handle,
          prompt: handoff.prompt,
          turn: batchNumber,
          batchesUsed,
          runsUsed,
          maxBatches: budget.maxBatches,
          maxRuns: budget.maxRuns,
        });
        effectivePrompt = hooked.prompt;
      } catch (err) {
        if (err instanceof HookAbortedError) {
          vetoedCount += 1;
          continue;
        }
        throw err;
      }

      if (signal.aborted || isShuttingDown()) return;
      if (!resolveMember(leader.agent.id)) return;

      const workerTeam = makeTeamMetadata({
        sessionId,
        rootMessageId: rootMessage.id,
        leaderAgentId: leader.agent.id,
        phase: "discussion",
        turn: batchNumber,
        sourceMessageId: handoff.sourceMessageId,
      });
      const workerResult = await executeStep({
        rootMessage,
        member: activeTarget,
        resolveMember: () => resolveMember(activeTarget.agent.id),
        isLeaderActive: () => Boolean(resolveMember(leader.agent.id)),
        prompt: effectivePrompt,
        runtimeContext: buildTeamProtocolContext({
          rootMessage,
          roster,
          leader,
          speaker: activeTarget,
          budget,
          runsUsed: runsUsed + 1,
          batchesUsed: batchNumber,
        }),
        team: workerTeam,
        signal,
      });

      if (workerResult.status === "skipped_leader_removed") {
        return;
      }
      if (workerResult.status === "skipped_removed") {
        skippedRemovedCount += 1;
        continue;
      }
      if (!batchStarted) {
        batchStarted = true;
        batchesUsed = batchNumber;
      }
      runsUsed += 1;
      executedInBatch += 1;
      appendTranscript(activeTarget, workerResult);
    }

    if (signal.aborted || isShuttingDown()) return;
    if (!resolveMember(leader.agent.id)) return;
    if (executedInBatch === 0) {
      if (vetoedCount > 0) stopReason = "handoffs vetoed by plugin";
      else if (skippedRemovedCount > 0) {
        stopReason = "requested team members are no longer in this conversation";
      } else if (hitRunBudget) {
        stopReason = "team run budget reached";
      }
      break;
    }

    if (signal.aborted || isShuttingDown()) return;
    if (!resolveMember(leader.agent.id)) return;
    if (runsUsed >= budget.maxRuns) {
      stopReason = "team run budget reached";
      break;
    }

    runsUsed += 1;
    const decisionTurn = batchesUsed + 1;
    const decisionTeam = makeTeamMetadata({
      sessionId,
      rootMessageId: rootMessage.id,
      leaderAgentId: leader.agent.id,
      phase: "discussion",
      turn: decisionTurn,
    });
    const summaryTeam = makeTeamMetadata({
      sessionId,
      rootMessageId: rootMessage.id,
      leaderAgentId: leader.agent.id,
      phase: "summary",
      turn: decisionTurn,
    });

    const leaderResult = await executeStep({
      rootMessage,
      member: leader,
      resolveMember: () => resolveMember(leader.agent.id),
      prompt: buildTeamLeaderDecisionPrompt(rootMessage, transcript),
      runtimeContext: buildTeamProtocolContext({
        rootMessage,
        roster,
        leader,
        speaker: leader,
        budget,
        runsUsed,
        batchesUsed,
      }),
      team: decisionTeam,
      resolveCompletionTeam: (body) =>
        parseTeamHandoffs(roster, leader.agent.id, "", body).length > 0
          ? decisionTeam
          : summaryTeam,
      signal,
    });
    appendTranscript(leader, leaderResult);

    if (
      signal.aborted ||
      isShuttingDown() ||
      leaderResult.status === "canceled" ||
      leaderResult.status === "skipped_removed"
    ) {
      return;
    }
    if (leaderResult.status === "failed") {
      stopReason = "leader decision failed";
      break;
    }

    handoffs = parseTeamHandoffs(
      roster,
      leader.agent.id,
      leaderResult.messageId ?? rootMessage.id,
      leaderResult.body,
    );
    if (handoffs.length === 0) return;
  }

  if (signal.aborted || isShuttingDown()) return;
  if (!resolveMember(leader.agent.id)) return;

  await executeStep({
    rootMessage,
    member: leader,
    resolveMember: () => resolveMember(leader.agent.id),
    prompt: buildTeamSummaryPrompt(rootMessage, transcript, stopReason),
    runtimeContext: buildTeamProtocolContext({
      rootMessage,
      roster,
      leader,
      speaker: leader,
      budget,
      runsUsed,
      batchesUsed,
      summaryMode: true,
      discussionDigest: formatTeamTranscript(transcript),
    }),
    team: makeTeamMetadata({
      sessionId,
      rootMessageId: rootMessage.id,
      leaderAgentId: leader.agent.id,
      phase: "summary",
      turn: batchesUsed + 1,
    }),
    signal,
  });
}
