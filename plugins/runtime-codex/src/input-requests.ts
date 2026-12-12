import type { RuntimeInputRequest } from "@agentx/plugin-sdk";
import { parseUserInputRequests } from "./protocol.ts";

interface PendingQuestionBatch {
  rpcId: string | number;
  remainingCount: number;
  answers: Record<string, { answers: string[] }>;
}

interface PendingUserInput {
  batch: PendingQuestionBatch;
  questionRefId: string;
}

let questionSeq = 0;

/**
 * Tracks multi-question `item/tool/requestUserInput` batches and aggregates
 * answers across out-of-order responses until the entire batch is ready to reply.
 */
export class PendingInputTracker {
  private readonly pending = new Map<string, PendingUserInput>();

  enqueue(rpcId: string | number, params: Record<string, unknown>): RuntimeInputRequest[] {
    const parsed = parseUserInputRequests(params, () => `codex_q_${Date.now()}_${++questionSeq}`);
    const batch: PendingQuestionBatch = {
      rpcId,
      remainingCount: parsed.length,
      answers: {},
    };
    const requests: RuntimeInputRequest[] = [];
    for (const item of parsed) {
      this.pending.set(item.request.questionId, { batch, questionRefId: item.questionRefId });
      requests.push(item.request);
    }
    return requests;
  }

  async answer(
    questionId: string,
    answerText: string,
    respond: (rpcId: string | number, result: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    const entry = this.pending.get(questionId);
    if (!entry) {
      throw new Error(`No pending Codex input request "${questionId}"`);
    }
    entry.batch.answers[entry.questionRefId] = { answers: [answerText] };
    if (entry.batch.remainingCount > 1) {
      entry.batch.remainingCount--;
      this.pending.delete(questionId);
      return;
    }
    await respond(entry.batch.rpcId, { answers: entry.batch.answers });
    entry.batch.remainingCount = 0;
    this.pending.delete(questionId);
  }

  clear(): void {
    this.pending.clear();
  }
}
