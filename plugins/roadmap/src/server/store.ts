import { randomBytes } from "node:crypto";
import type { PluginSqlHandle } from "@agentx/plugin-sdk";
import type {
  CreateStageInput,
  CreateTaskInput,
  RoadmapStage,
  RoadmapStageStatus,
  RoadmapStageWithTasks,
  RoadmapTask,
  UpdateStageInput,
  UpdateTaskInput,
} from "../schema.ts";
import { RoadmapError } from "./errors.ts";

interface StageRow {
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

interface TaskRow {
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

function mapStage(row: StageRow): RoadmapStage {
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

function mapTask(row: TaskRow): RoadmapTask {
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

function assertUniqueBelongingIds(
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

export class RoadmapStore {
  private readonly sql: PluginSqlHandle;

  constructor(sql: PluginSqlHandle) {
    this.sql = sql;
  }

  listProjectRoadmap(projectId: string, orgId: string): RoadmapStageWithTasks[] {
    const stageRows = this.sql.all<StageRow>(
      `SELECT id, org_id, project_id, name, description, status, position, created_at, updated_at
       FROM p_roadmap_stages
       WHERE project_id = ? AND org_id = ?
       ORDER BY position ASC, created_at ASC, id ASC`,
      projectId,
      orgId,
    );
    const taskRows = this.sql.all<TaskRow>(
      `SELECT t.id, t.org_id, t.stage_id, t.title, t.description, t.completed, t.position, t.created_at, t.updated_at
       FROM p_roadmap_tasks t
       INNER JOIN p_roadmap_stages s ON s.id = t.stage_id
       WHERE s.project_id = ? AND s.org_id = ?
       ORDER BY t.position ASC, t.created_at ASC, t.id ASC`,
      projectId,
      orgId,
    );

    const tasksByStage = new Map<string, RoadmapTask[]>();
    for (const row of taskRows) {
      const task = mapTask(row);
      const bucket = tasksByStage.get(task.stageId);
      if (bucket) bucket.push(task);
      else tasksByStage.set(task.stageId, [task]);
    }

    return stageRows.map((row) => {
      const stage = mapStage(row);
      return {
        stage,
        tasks: tasksByStage.get(stage.id) ?? [],
      };
    });
  }

  getStage(stageId: string): RoadmapStage | null {
    const row = this.sql.get<StageRow>(
      `SELECT id, org_id, project_id, name, description, status, position, created_at, updated_at
       FROM p_roadmap_stages
       WHERE id = ?`,
      stageId,
    );
    return row ? mapStage(row) : null;
  }

  createStage(orgId: string, projectId: string, input: CreateStageInput): RoadmapStage {
    return this.sql.transaction(() => {
      const maxRow = this.sql.get<{ max_pos: number | null }>(
        "SELECT MAX(position) AS max_pos FROM p_roadmap_stages WHERE project_id = ? AND org_id = ?",
        projectId,
        orgId,
      );
      const position =
        maxRow?.max_pos === null || maxRow?.max_pos === undefined ? 0 : maxRow.max_pos + 1;
      const now = Date.now();
      const id = `rms_${randomBytes(10).toString("hex")}`;
      const description = input.description ?? "";

      this.sql.run(
        `INSERT INTO p_roadmap_stages (id, org_id, project_id, name, description, status, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        orgId,
        projectId,
        input.name,
        description,
        "active",
        position,
        now,
        now,
      );

      return {
        id,
        orgId,
        projectId,
        name: input.name,
        description,
        status: "active",
        position,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  updateStage(stageId: string, input: UpdateStageInput): RoadmapStage {
    return this.sql.transaction(() => {
      const current = this.getStage(stageId);
      if (!current) {
        throw new RoadmapError(404, "stage_not_found", "Roadmap stage not found");
      }
      const name = input.name ?? current.name;
      const description = input.description ?? current.description;
      const status: RoadmapStageStatus = input.status ?? current.status;
      const updatedAt = Date.now();

      this.sql.run(
        `UPDATE p_roadmap_stages
         SET name = ?, description = ?, status = ?, updated_at = ?
         WHERE id = ?`,
        name,
        description,
        status,
        updatedAt,
        stageId,
      );

      return {
        ...current,
        name,
        description,
        status,
        updatedAt,
      };
    });
  }

  deleteStage(stageId: string): boolean {
    const res = this.sql.run("DELETE FROM p_roadmap_stages WHERE id = ?", stageId);
    return res.changes > 0;
  }

  reorderStages(orgId: string, projectId: string, ids: readonly string[]): RoadmapStage[] {
    return this.sql.transaction(() => {
      const existingRows = this.sql.all<StageRow>(
        `SELECT id, org_id, project_id, name, description, status, position, created_at, updated_at
         FROM p_roadmap_stages
         WHERE project_id = ? AND org_id = ?
         ORDER BY position ASC, created_at ASC, id ASC`,
        projectId,
        orgId,
      );
      const orderedIds = assertUniqueBelongingIds(
        ids,
        existingRows.map((r) => r.id),
        "stage",
      );
      const now = Date.now();
      for (let i = 0; i < orderedIds.length; i++) {
        this.sql.run(
          "UPDATE p_roadmap_stages SET position = ?, updated_at = ? WHERE id = ? AND project_id = ? AND org_id = ?",
          i,
          now,
          orderedIds[i] ?? "",
          projectId,
          orgId,
        );
      }
      const updatedRows = this.sql.all<StageRow>(
        `SELECT id, org_id, project_id, name, description, status, position, created_at, updated_at
         FROM p_roadmap_stages
         WHERE project_id = ? AND org_id = ?
         ORDER BY position ASC, created_at ASC, id ASC`,
        projectId,
        orgId,
      );
      return updatedRows.map(mapStage);
    });
  }

  getTask(taskId: string): RoadmapTask | null {
    const row = this.sql.get<TaskRow>(
      `SELECT id, org_id, stage_id, title, description, completed, position, created_at, updated_at
       FROM p_roadmap_tasks
       WHERE id = ?`,
      taskId,
    );
    return row ? mapTask(row) : null;
  }

  createTask(stage: RoadmapStage, input: CreateTaskInput): RoadmapTask {
    return this.sql.transaction(() => {
      const freshStage = this.getStage(stage.id);
      if (!freshStage) {
        throw new RoadmapError(404, "stage_not_found", "Roadmap stage not found");
      }
      const maxRow = this.sql.get<{ max_pos: number | null }>(
        "SELECT MAX(position) AS max_pos FROM p_roadmap_tasks WHERE stage_id = ?",
        freshStage.id,
      );
      const position =
        maxRow?.max_pos === null || maxRow?.max_pos === undefined ? 0 : maxRow.max_pos + 1;
      const now = Date.now();
      const id = `rmt_${randomBytes(10).toString("hex")}`;
      const description = input.description ?? "";

      this.sql.run(
        `INSERT INTO p_roadmap_tasks (id, org_id, stage_id, title, description, completed, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        freshStage.orgId,
        freshStage.id,
        input.title,
        description,
        0,
        position,
        now,
        now,
      );

      return {
        id,
        orgId: freshStage.orgId,
        stageId: freshStage.id,
        title: input.title,
        description,
        completed: false,
        position,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  updateTask(taskId: string, input: UpdateTaskInput): RoadmapTask {
    return this.sql.transaction(() => {
      const current = this.getTask(taskId);
      if (!current) {
        throw new RoadmapError(404, "task_not_found", "Roadmap task not found");
      }
      const currentStage = this.getStage(current.stageId);
      if (!currentStage) {
        throw new RoadmapError(404, "stage_not_found", "Roadmap stage not found");
      }

      let nextStageId = current.stageId;
      let nextPosition = current.position;
      if (input.stageId !== undefined && input.stageId !== current.stageId) {
        const targetStage = this.getStage(input.stageId);
        if (!targetStage) {
          throw new RoadmapError(404, "stage_not_found", "Target roadmap stage not found");
        }
        if (
          targetStage.orgId !== currentStage.orgId ||
          targetStage.projectId !== currentStage.projectId
        ) {
          throw new RoadmapError(
            400,
            "invalid_stage_move",
            "Cannot move roadmap task across different projects",
          );
        }
        const maxRow = this.sql.get<{ max_pos: number | null }>(
          "SELECT MAX(position) AS max_pos FROM p_roadmap_tasks WHERE stage_id = ?",
          targetStage.id,
        );
        nextStageId = targetStage.id;
        nextPosition =
          maxRow?.max_pos === null || maxRow?.max_pos === undefined ? 0 : maxRow.max_pos + 1;
      }

      const title = input.title ?? current.title;
      const description = input.description ?? current.description;
      const completed = input.completed ?? current.completed;
      const updatedAt = Date.now();

      this.sql.run(
        `UPDATE p_roadmap_tasks
         SET stage_id = ?, title = ?, description = ?, completed = ?, position = ?, updated_at = ?
         WHERE id = ?`,
        nextStageId,
        title,
        description,
        completed ? 1 : 0,
        nextPosition,
        updatedAt,
        taskId,
      );

      return {
        ...current,
        stageId: nextStageId,
        title,
        description,
        completed,
        position: nextPosition,
        updatedAt,
      };
    });
  }

  deleteTask(taskId: string): boolean {
    const res = this.sql.run("DELETE FROM p_roadmap_tasks WHERE id = ?", taskId);
    return res.changes > 0;
  }

  reorderTasks(stageId: string, ids: readonly string[]): RoadmapTask[] {
    return this.sql.transaction(() => {
      const existingRows = this.sql.all<TaskRow>(
        `SELECT id, org_id, stage_id, title, description, completed, position, created_at, updated_at
         FROM p_roadmap_tasks
         WHERE stage_id = ?
         ORDER BY position ASC, created_at ASC, id ASC`,
        stageId,
      );
      const orderedIds = assertUniqueBelongingIds(
        ids,
        existingRows.map((r) => r.id),
        "task",
      );
      const now = Date.now();
      for (let i = 0; i < orderedIds.length; i++) {
        this.sql.run(
          "UPDATE p_roadmap_tasks SET position = ?, updated_at = ? WHERE id = ? AND stage_id = ?",
          i,
          now,
          orderedIds[i] ?? "",
          stageId,
        );
      }
      const updatedRows = this.sql.all<TaskRow>(
        `SELECT id, org_id, stage_id, title, description, completed, position, created_at, updated_at
         FROM p_roadmap_tasks
         WHERE stage_id = ?
         ORDER BY position ASC, created_at ASC, id ASC`,
        stageId,
      );
      return updatedRows.map(mapTask);
    });
  }
}
