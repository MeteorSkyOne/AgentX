import { randomBytes } from "node:crypto";
import type { PluginSqlHandle, PluginSqlTxHandle } from "@agentx/plugin-sdk";
import {
  type CreateStageInput,
  type CreateTaskInput,
  MAX_STAGES_PER_PROJECT,
  MAX_TASKS_PER_STAGE,
  type MoveDirection,
  type RoadmapStage,
  type RoadmapStageStatus,
  type RoadmapStageWithTasks,
  type RoadmapTask,
  type UpdateStageInput,
  type UpdateTaskInput,
} from "../schema.ts";
import { RoadmapError } from "./errors.ts";
import {
  assertUniqueBelongingIds,
  computeAdjacentMoveOrder,
  mapStage,
  mapTask,
  type StageRow,
  type TaskRow,
} from "./store-helpers.ts";

export class RoadmapStore {
  private readonly sql: PluginSqlHandle;

  constructor(sql: PluginSqlHandle) {
    this.sql = sql;
  }

  private listStageRows(
    db: PluginSqlHandle | PluginSqlTxHandle,
    projectId: string,
    orgId: string,
  ): StageRow[] {
    return db.all<StageRow>(
      `SELECT id, org_id, project_id, name, description, status, position, created_at, updated_at
       FROM p_roadmap_stages
       WHERE project_id = ? AND org_id = ?
       ORDER BY position ASC, created_at ASC, id ASC`,
      projectId,
      orgId,
    );
  }

  private applyStageOrder(
    tx: PluginSqlTxHandle,
    orgId: string,
    projectId: string,
    orderedIds: readonly string[],
  ): RoadmapStage[] {
    const now = Date.now();
    for (let i = 0; i < orderedIds.length; i++) {
      tx.run(
        "UPDATE p_roadmap_stages SET position = ?, updated_at = ? WHERE id = ? AND project_id = ? AND org_id = ?",
        i,
        now,
        orderedIds[i] ?? "",
        projectId,
        orgId,
      );
    }
    return this.listStageRows(tx, projectId, orgId).map(mapStage);
  }

  private listTaskRows(db: PluginSqlHandle | PluginSqlTxHandle, stageId: string): TaskRow[] {
    return db.all<TaskRow>(
      `SELECT id, org_id, stage_id, title, description, completed, position, created_at, updated_at
       FROM p_roadmap_tasks
       WHERE stage_id = ?
       ORDER BY position ASC, created_at ASC, id ASC`,
      stageId,
    );
  }

  private applyTaskOrder(
    tx: PluginSqlTxHandle,
    stageId: string,
    orderedIds: readonly string[],
  ): RoadmapTask[] {
    const now = Date.now();
    for (let i = 0; i < orderedIds.length; i++) {
      tx.run(
        "UPDATE p_roadmap_tasks SET position = ?, updated_at = ? WHERE id = ? AND stage_id = ?",
        i,
        now,
        orderedIds[i] ?? "",
        stageId,
      );
    }
    return this.listTaskRows(tx, stageId).map(mapTask);
  }

  listProjectRoadmap(projectId: string, orgId: string): RoadmapStageWithTasks[] {
    const stageRows = this.listStageRows(this.sql, projectId, orgId);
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
    return this.sql.transaction((tx) => {
      const stats = tx.get<{ count: number; max_pos: number | null }>(
        "SELECT COUNT(*) AS count, MAX(position) AS max_pos FROM p_roadmap_stages WHERE project_id = ? AND org_id = ?",
        projectId,
        orgId,
      );
      if ((stats?.count ?? 0) >= MAX_STAGES_PER_PROJECT) {
        throw new RoadmapError(
          409,
          "stage_limit_reached",
          `Project reached maximum roadmap stage limit (${MAX_STAGES_PER_PROJECT})`,
        );
      }
      const position =
        stats?.max_pos === null || stats?.max_pos === undefined ? 0 : stats.max_pos + 1;
      const now = Date.now();
      const id = `rms_${randomBytes(10).toString("hex")}`;
      const description = input.description ?? "";

      tx.run(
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
    return this.sql.transaction((tx) => {
      const current = this.getStage(stageId);
      if (!current) {
        throw new RoadmapError(404, "stage_not_found", "Roadmap stage not found");
      }
      const name = input.name ?? current.name;
      const description = input.description ?? current.description;
      const status: RoadmapStageStatus = input.status ?? current.status;
      const updatedAt = Date.now();

      tx.run(
        `UPDATE p_roadmap_stages
         SET name = ?, description = ?, status = ?, updated_at = ?
         WHERE id = ?`,
        name,
        description,
        status,
        updatedAt,
        stageId,
      );

      return { ...current, name, description, status, updatedAt };
    });
  }

  deleteStage(stageId: string): boolean {
    const res = this.sql.run("DELETE FROM p_roadmap_stages WHERE id = ?", stageId);
    return res.changes > 0;
  }

  reorderStages(orgId: string, projectId: string, ids: readonly string[]): RoadmapStage[] {
    return this.sql.transaction((tx) => {
      const existingRows = this.listStageRows(tx, projectId, orgId);
      const orderedIds = assertUniqueBelongingIds(
        ids,
        existingRows.map((r) => r.id),
        "stage",
      );
      return this.applyStageOrder(tx, orgId, projectId, orderedIds);
    });
  }

  moveStage(
    orgId: string,
    projectId: string,
    stageId: string,
    direction: MoveDirection,
  ): RoadmapStage[] {
    return this.sql.transaction((tx) => {
      const existingRows = this.listStageRows(tx, projectId, orgId);
      const nextIds = computeAdjacentMoveOrder(
        existingRows.map((r) => r.id),
        stageId,
        direction,
      );
      if (!nextIds) {
        throw new RoadmapError(404, "stage_not_found", "Roadmap stage not found");
      }
      return this.applyStageOrder(tx, orgId, projectId, nextIds);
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
    return this.sql.transaction((tx) => {
      const freshStage = this.getStage(stage.id);
      if (!freshStage) {
        throw new RoadmapError(404, "stage_not_found", "Roadmap stage not found");
      }
      const stats = tx.get<{ count: number; max_pos: number | null }>(
        "SELECT COUNT(*) AS count, MAX(position) AS max_pos FROM p_roadmap_tasks WHERE stage_id = ?",
        freshStage.id,
      );
      if ((stats?.count ?? 0) >= MAX_TASKS_PER_STAGE) {
        throw new RoadmapError(
          409,
          "task_limit_reached",
          `Stage reached maximum roadmap task limit (${MAX_TASKS_PER_STAGE})`,
        );
      }
      const position =
        stats?.max_pos === null || stats?.max_pos === undefined ? 0 : stats.max_pos + 1;
      const now = Date.now();
      const id = `rmt_${randomBytes(10).toString("hex")}`;
      const description = input.description ?? "";

      tx.run(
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
    return this.sql.transaction((tx) => {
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
        const stats = tx.get<{ count: number; max_pos: number | null }>(
          "SELECT COUNT(*) AS count, MAX(position) AS max_pos FROM p_roadmap_tasks WHERE stage_id = ?",
          targetStage.id,
        );
        if ((stats?.count ?? 0) >= MAX_TASKS_PER_STAGE) {
          throw new RoadmapError(
            409,
            "task_limit_reached",
            `Target stage reached maximum roadmap task limit (${MAX_TASKS_PER_STAGE})`,
          );
        }
        nextStageId = targetStage.id;
        nextPosition =
          stats?.max_pos === null || stats?.max_pos === undefined ? 0 : stats.max_pos + 1;
      }

      const title = input.title ?? current.title;
      const description = input.description ?? current.description;
      const completed = input.completed ?? current.completed;
      const updatedAt = Date.now();

      tx.run(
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
    return this.sql.transaction((tx) => {
      const existingRows = this.listTaskRows(tx, stageId);
      const orderedIds = assertUniqueBelongingIds(
        ids,
        existingRows.map((r) => r.id),
        "task",
      );
      return this.applyTaskOrder(tx, stageId, orderedIds);
    });
  }

  moveTask(stageId: string, taskId: string, direction: MoveDirection): RoadmapTask[] {
    return this.sql.transaction((tx) => {
      const existingRows = this.listTaskRows(tx, stageId);
      const nextIds = computeAdjacentMoveOrder(
        existingRows.map((r) => r.id),
        taskId,
        direction,
      );
      if (!nextIds) {
        throw new RoadmapError(404, "task_not_found", "Roadmap task not found");
      }
      return this.applyTaskOrder(tx, stageId, nextIds);
    });
  }
}
