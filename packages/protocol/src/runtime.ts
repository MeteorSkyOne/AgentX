import { z } from "zod";
import {
  type Agent,
  AgentGoalSchema,
  AgentPlanSchema,
  type AgentProviderLimits,
  type BackgroundTaskOutput,
  type BackgroundTaskSchema,
  ContextUsageSchema,
  type ConversationSkill,
  ProcessItemSchema,
  SystemPromptModeSchema,
  type Workspace,
} from "./domain.ts";
import { InputRequestOptionSchema } from "./events.ts";

export const RuntimeAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  kind: z.enum(["image", "text", "file"]),
  sizeBytes: z.number().int().nonnegative(),
  localPath: z.string(),
});
export type RuntimeAttachment = z.infer<typeof RuntimeAttachmentSchema>;

export const StartSessionRequestSchema = z.object({
  agentId: z.string(),
  workspacePath: z.string(),
  instructionWorkspacePath: z.string().optional(),
  model: z.string().default(""),
  effort: z.string().default(""),
  systemPrompt: z.string().default(""),
  systemPromptMode: SystemPromptModeSchema.default("append"),
  permissionMode: z.string().default("acceptEdits"),
  fastMode: z.boolean().default(false),
  yoloMode: z.boolean().default(false),
  env: z.record(z.string()).default({}),
  sessionKey: z.string(),
  previousSessionId: z.string().optional(),
  freshContext: z.boolean().optional(),
  runtimeConfig: z.record(z.unknown()).default({}),
});
export type StartSessionRequest = z.infer<typeof StartSessionRequestSchema>;

export const RuntimeInputSchema = z.object({
  prompt: z.string(),
  context: z.string().optional(),
  attachments: z.array(RuntimeAttachmentSchema).default([]),
});
export type RuntimeInput = z.infer<typeof RuntimeInputSchema>;

export const RuntimeUsageSchema = z.object({
  model: z.string().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheCreationInputTokens: z.number().int().nonnegative().optional(),
  cacheReadInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  totalCostUsd: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  durationApiMs: z.number().nonnegative().optional(),
  firstTokenAt: z.number().int().nonnegative().optional(),
  generationDurationMs: z.number().nonnegative().optional(),
  context: ContextUsageSchema.optional(),
  raw: z.unknown().optional(),
});
export type RuntimeUsage = z.infer<typeof RuntimeUsageSchema>;

export const RuntimeInputRequestSchema = z.object({
  questionId: z.string(),
  question: z.string(),
  toolCallId: z.string().optional(),
  options: z.array(InputRequestOptionSchema).default([]),
});
export type RuntimeInputRequest = z.infer<typeof RuntimeInputRequestSchema>;

export const RuntimeEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("delta"),
    text: z.string().default(""),
    thinking: z.string().optional(),
    process: z.array(ProcessItemSchema).optional(),
    clearText: z.boolean().optional(),
    goal: AgentGoalSchema.optional(),
    plan: AgentPlanSchema.optional(),
  }),
  z.object({
    type: z.literal("input_request"),
    request: RuntimeInputRequestSchema,
  }),
  z.object({
    type: z.literal("completed"),
    text: z.string().optional(),
    usage: RuntimeUsageSchema.optional(),
    goal: AgentGoalSchema.optional(),
    plan: AgentPlanSchema.optional(),
  }),
  z.object({
    type: z.literal("failed"),
    error: z.string(),
    staleSession: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("steer_ready"),
  }),
  z.object({
    type: z.literal("canceled"),
  }),
]);
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;

export class RuntimeSteerUncertainError extends Error {
  readonly deliveryUnknown = true;

  constructor(message: string) {
    super(message);
    this.name = "RuntimeSteerUncertainError";
  }
}

export class BackgroundTaskNotFoundError extends Error {
  constructor(message = "Background task not found") {
    super(message);
    this.name = "BackgroundTaskNotFoundError";
  }
}

export class BackgroundTaskOutputAccessError extends Error {
  constructor(message = "Background task output access denied") {
    super(message);
    this.name = "BackgroundTaskOutputAccessError";
  }
}

export class BackgroundTaskTimeoutError extends Error {
  constructor(message = "Background task operation timed out") {
    super(message);
    this.name = "BackgroundTaskTimeoutError";
  }
}

export class BackgroundTaskStopRejectedError extends Error {
  constructor(message = "Background task stop rejected") {
    super(message);
    this.name = "BackgroundTaskStopRejectedError";
  }
}

export interface AgentSessionHandle {
  send(input: RuntimeInput, signal?: AbortSignal): Promise<void>;
  events(): AsyncIterable<RuntimeEvent>;
  currentSessionId(): string;
  isAlive(): boolean;
  close(): Promise<void>;
  respondToInputRequest(questionId: string, answer: string): Promise<void>;
  canSteer?(): boolean;
  /**
   * Injects a follow-up prompt into the currently active turn. Implementations MUST honor `signal`
   * and throw `RuntimeSteerUncertainError` (after recycling the session/process) if the request
   * times out, is aborted after dispatch, or loses transport before an explicit acknowledgment.
   */
  steer?(input: RuntimeInput, signal?: AbortSignal): Promise<void>;
  interrupt?(): Promise<void>;
  stopSubagent?(toolCallId: string): Promise<void>;
  adoptBackgroundTurn?(signal?: AbortSignal): Promise<void>;
  getContextUsage?(signal?: AbortSignal): Promise<z.infer<typeof ContextUsageSchema> | null>;
}

export const RuntimeCommandDescriptorSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  source: z.string().optional(),
});
export type RuntimeCommandDescriptor = z.infer<typeof RuntimeCommandDescriptorSchema>;

export interface BackgroundTurnOfferOptions {
  /**
   * True when the runtime has already captured a complete background turn in memory and is NOT
   * holding an exclusive process turn lock that would block a preparing foreground run.
   */
  detached?: boolean;
}

export interface AgentRuntimeProvider {
  readonly kind: string;
  readonly displayName: string;
  startSession(req: StartSessionRequest, signal?: AbortSignal): Promise<AgentSessionHandle>;
  onBackgroundTurn?(
    handler: (sessionKey: string, options?: BackgroundTurnOfferOptions) => boolean,
  ): () => void;
  /**
   * Optional: releases or recycles a claimed (not yet adopted) background turn when the host
   * abandons adoption due to timeout, cancellation, or membership changes.
   */
  abandonBackgroundTurn?(sessionKey: string): void | Promise<void>;
  onBackgroundTasks?(
    handler: (sessionKey: string, tasks: z.infer<typeof BackgroundTaskSchema>[]) => void,
  ): () => void;
  stopBackgroundTask?(sessionKey: string, taskId: string, signal?: AbortSignal): Promise<void>;
  readBackgroundTaskOutput?(
    sessionKey: string,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<BackgroundTaskOutput>;
  getLimits?(ctx: {
    agent: Agent;
    workspace: Workspace;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<AgentProviderLimits>;
  listSkills?(ctx: {
    agent: Agent;
    workspace: Workspace;
    configWorkspace?: Workspace;
    signal?: AbortSignal;
  }): Promise<ConversationSkill[]>;
  listCommands?(ctx: {
    agent: Agent;
    workspace: Workspace;
    signal?: AbortSignal;
  }): Promise<RuntimeCommandDescriptor[]>;
  resetIdle?(): Promise<void> | void;
  shutdown?(): Promise<void>;
}
