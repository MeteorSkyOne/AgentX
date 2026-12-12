import type { MoveDirection, RoadmapStage, RoadmapTask } from "../schema.ts";
import { RoadmapError } from "./errors.ts";

export interface StageRow {
  id: string;
  org_id: string;
  project_id: string;
  name: string;
  description: string;
  status: string;
  position: number;
  created_at: number;
  updated_at: number;
}

export interface TaskRow {
  id: string;
  org_id: string;
  stage_id: string;
  title: string;
  description: string;
  completed: number;
  position: number;
  created_at: number;
  updated_at: number;
}

export function mapStage(row: StageRow): RoadmapStage {
  return {
    id: row.id,
    orgId: row.org_id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    status: row.status === "completed" ? "completed" : "active",
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapTask(row: TaskRow): RoadmapTask {
  return {
    id: row.id,
    orgId: row.org_id,
    stageId: row.stage_id,
    title: row.title,
    description: row.description,
    completed: row.completed !== 0,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function assertUniqueBelongingIds(
  requestedIds: readonly string[],
  existingIds: readonly string[],
  label: string,
): string[] {
  const existingSet = new Set(existingIds);
  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const id of requestedIds) {
    if (seen.has(id)) {
      throw new RoadmapError(
        400,
        "invalid_reorder",
        `Duplicate ${label} ID in reorder list: ${id}`,
      );
    }
    if (!existingSet.has(id)) {
      throw new RoadmapError(
        400,
        "invalid_reorder",
        `Unknown or out-of-scope ${label} ID in reorder list: ${id}`,
      );
    }
    seen.add(id);
    ordered.push(id);
  }

  for (const id of existingIds) {
    if (!seen.has(id)) {
      ordered.push(id);
    }
  }
  return ordered;
}

export function computeAdjacentMoveOrder(
  existingIds: readonly string[],
  targetId: string,
  direction: MoveDirection,
): string[] | null {
  const index = existingIds.indexOf(targetId);
  if (index < 0) return null;
  const swapWith = direction === "up" ? index - 1 : index + 1;
  if (swapWith < 0 || swapWith >= existingIds.length) {
    return [...existingIds];
  }
  const next = [...existingIds];
  const a = next[index];
  const b = next[swapWith];
  if (!a || !b) return [...existingIds];
  next[index] = b;
  next[swapWith] = a;
  return next;
}
