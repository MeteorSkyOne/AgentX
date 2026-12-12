import { z } from "zod";

export const ROADMAP_PLUGIN_ID = "roadmap";
export const MAX_STAGE_NAME_CHARS = 200;
export const MAX_TASK_TITLE_CHARS = 300;
export const MAX_DESCRIPTION_CHARS = 4_000;
export const MAX_STAGES_PER_PROJECT = 500;
export const MAX_TASKS_PER_STAGE = 500;
export const MAX_REORDER_IDS = 500;

export const RoadmapStageStatusSchema = z.enum(["active", "completed"]);
export type RoadmapStageStatus = z.infer<typeof RoadmapStageStatusSchema>;

export const RoadmapStageSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  projectId: z.string(),
  name: z.string(),
  description: z.string(),
  status: RoadmapStageStatusSchema,
  position: z.number().int().min(0),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type RoadmapStage = z.infer<typeof RoadmapStageSchema>;

export const RoadmapTaskSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  stageId: z.string(),
  title: z.string(),
  description: z.string(),
  completed: z.boolean(),
  position: z.number().int().min(0),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type RoadmapTask = z.infer<typeof RoadmapTaskSchema>;

export const RoadmapStageWithTasksSchema = z.object({
  stage: RoadmapStageSchema,
  tasks: z.array(RoadmapTaskSchema),
});
export type RoadmapStageWithTasks = z.infer<typeof RoadmapStageWithTasksSchema>;

export const ProjectRoadmapResponseSchema = z.object({
  projectId: z.string(),
  stages: z.array(RoadmapStageWithTasksSchema),
});
export type ProjectRoadmapResponse = z.infer<typeof ProjectRoadmapResponseSchema>;

export const CreateStageInputSchema = z.object({
  name: z.string().trim().min(1).max(MAX_STAGE_NAME_CHARS),
  description: z.string().trim().max(MAX_DESCRIPTION_CHARS).optional(),
});
export type CreateStageInput = z.infer<typeof CreateStageInputSchema>;

export const UpdateStageInputSchema = z.object({
  name: z.string().trim().min(1).max(MAX_STAGE_NAME_CHARS).optional(),
  description: z.string().trim().max(MAX_DESCRIPTION_CHARS).optional(),
  status: RoadmapStageStatusSchema.optional(),
});
export type UpdateStageInput = z.infer<typeof UpdateStageInputSchema>;

export const CreateTaskInputSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TASK_TITLE_CHARS),
  description: z.string().trim().max(MAX_DESCRIPTION_CHARS).optional(),
});
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

export const UpdateTaskInputSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TASK_TITLE_CHARS).optional(),
  description: z.string().trim().max(MAX_DESCRIPTION_CHARS).optional(),
  completed: z.boolean().optional(),
  stageId: z.string().min(1).optional(),
});
export type UpdateTaskInput = z.infer<typeof UpdateTaskInputSchema>;

export const ReorderIdsInputSchema = z.object({
  ids: z.array(z.string().min(1)).max(MAX_REORDER_IDS),
});
export type ReorderIdsInput = z.infer<typeof ReorderIdsInputSchema>;

export const MoveDirectionSchema = z.enum(["up", "down"]);
export type MoveDirection = z.infer<typeof MoveDirectionSchema>;

export const MoveItemInputSchema = z.object({
  direction: MoveDirectionSchema,
});
export type MoveItemInput = z.infer<typeof MoveItemInputSchema>;
