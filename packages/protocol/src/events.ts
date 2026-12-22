import { z } from "zod";
import {
  AgentGoalSchema,
  AgentPlanSchema,
  BackgroundTaskSchema,
  ConversationTypeSchema,
  MessageSchema,
  ProcessItemSchema,
  TeamMetadataSchema,
} from "./domain.ts";
import { NonEmptyIdSchema, TimestampMsSchema } from "./ids.ts";

export const InputRequestOptionSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
});
export type InputRequestOption = z.infer<typeof InputRequestOptionSchema>;

export const InputRequestPayloadSchema = z.object({
  runId: NonEmptyIdSchema,
  agentId: NonEmptyIdSchema,
  questionId: NonEmptyIdSchema,
  question: z.string(),
  options: z.array(InputRequestOptionSchema).default([]),
  team: TeamMetadataSchema.optional(),
});
export type InputRequestPayload = z.infer<typeof InputRequestPayloadSchema>;

// Optional for events originating from older hosts and plugins.
const runTiming = {
  startedAt: TimestampMsSchema.optional(),
  elapsedMs: z.number().int().nonnegative().optional(),
};

export const KernelEventMapSchema = {
  "message.created": z.object({ message: MessageSchema }),
  "message.updated": z.object({ message: MessageSchema }),
  "message.deleted": z.object({ messageId: NonEmptyIdSchema }),
  "run.started": z.object({
    ...runTiming,
    runId: NonEmptyIdSchema,
    agentId: NonEmptyIdSchema,
    team: TeamMetadataSchema.optional(),
  }),
  "run.delta": z.object({
    ...runTiming,
    runId: NonEmptyIdSchema,
    agentId: NonEmptyIdSchema,
    text: z.string().default(""),
    thinking: z.string().optional(),
    process: z.array(ProcessItemSchema).optional(),
    clearText: z.boolean().optional(),
    team: TeamMetadataSchema.optional(),
  }),
  "run.progress": z.object({
    runId: NonEmptyIdSchema,
    agentId: NonEmptyIdSchema,
    goal: AgentGoalSchema.optional(),
    plan: AgentPlanSchema.optional(),
    team: TeamMetadataSchema.optional(),
  }),
  "run.completed": z.object({
    runId: NonEmptyIdSchema,
    agentId: NonEmptyIdSchema,
    messageId: NonEmptyIdSchema.optional(),
    team: TeamMetadataSchema.optional(),
  }),
  "run.canceled": z.object({
    runId: NonEmptyIdSchema,
    agentId: NonEmptyIdSchema,
    team: TeamMetadataSchema.optional(),
  }),
  "run.failed": z.object({
    ...runTiming,
    runId: NonEmptyIdSchema,
    agentId: NonEmptyIdSchema.optional(),
    error: z.string(),
    persisted: z.boolean().default(false),
    team: TeamMetadataSchema.optional(),
  }),
  "run.input_request": InputRequestPayloadSchema,
  "run.input_resolved": z.object({
    runId: NonEmptyIdSchema,
    agentId: NonEmptyIdSchema,
    questionId: NonEmptyIdSchema,
    team: TeamMetadataSchema.optional(),
  }),
  "queue.added": z.object({
    queueId: NonEmptyIdSchema,
    messageId: NonEmptyIdSchema,
    agentId: NonEmptyIdSchema,
    body: z.string(),
    canSteer: z.boolean(),
    createdAt: TimestampMsSchema,
  }),
  "queue.removed": z.object({
    queueId: NonEmptyIdSchema,
    status: z.enum(["dispatched", "steered", "canceled"]),
  }),
  "background_tasks.updated": z.object({
    agentId: NonEmptyIdSchema,
    tasks: z.array(BackgroundTaskSchema),
  }),
  "plugin.state_changed": z.object({
    pluginId: z.string(),
    state: z.string(),
    error: z.string().optional(),
  }),
  "plugin.custom": z.object({
    pluginId: z.string(),
    name: z.string(),
    orgId: NonEmptyIdSchema.optional(),
    conversationType: ConversationTypeSchema.optional(),
    conversationId: NonEmptyIdSchema.optional(),
    data: z.unknown(),
  }),
} as const;

export type KernelEventType = keyof typeof KernelEventMapSchema;

export type KernelEventPayloads = {
  [K in KernelEventType]: z.infer<(typeof KernelEventMapSchema)[K]>;
};

export interface KernelEventEnvelope<K extends KernelEventType = KernelEventType> {
  id: string;
  type: K;
  orgId: string;
  conversationType?: z.infer<typeof ConversationTypeSchema>;
  conversationId?: string;
  payload: KernelEventPayloads[K];
  createdAt: number;
}
