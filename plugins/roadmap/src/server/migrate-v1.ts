import type { V1PluginMigrator } from "@agentx/plugin-sdk";
import { ROADMAP_PLUGIN_ID } from "../schema.ts";
import { ROADMAP_MIGRATIONS } from "./migrations.ts";

function normalizeStageStatus(
  raw: unknown,
  stageId: string,
  warn: (msg: string) => void,
): "active" | "completed" {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "completed" || s === "done") return "completed";
  if (s === "" || s === "active") return "active";
  warn(`Roadmap stage "${stageId}": unknown status "${String(raw)}" normalized to "active"`);
  return "active";
}

function normalizePosition(raw: unknown): number {
  const n = Number(raw ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

export const roadmapV1Migrator: V1PluginMigrator = {
  pluginId: ROADMAP_PLUGIN_ID,
  sourceTables: ["roadmap_stages", "roadmap_tasks"],
  migrate(ctx) {
    const sql = ctx.pluginDb.forPlugin(ROADMAP_PLUGIN_ID);
    sql.migrate(ROADMAP_MIGRATIONS);

    const stages = ctx.readTable("roadmap_stages");
    for (const s of stages) {
      const id = String(s.id);
      const createdAt = ctx.parseTimestamp(s.created_at, `roadmap_stages:${id}`);
      const updatedAt = ctx.parseTimestamp(s.updated_at ?? s.created_at, `roadmap_stages:${id}`);
      sql.run(
        `INSERT INTO p_roadmap_stages (
          id, org_id, project_id, name, description, status, position, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        String(s.org_id),
        String(s.project_id),
        String(s.name ?? ""),
        String(s.description ?? ""),
        normalizeStageStatus(s.status, id, ctx.warn),
        normalizePosition(s.position),
        createdAt,
        updatedAt,
      );
    }

    const tasks = ctx.readTable("roadmap_tasks");
    for (const t of tasks) {
      const id = String(t.id);
      const createdAt = ctx.parseTimestamp(t.created_at, `roadmap_tasks:${id}`);
      const updatedAt = ctx.parseTimestamp(t.updated_at ?? t.created_at, `roadmap_tasks:${id}`);
      sql.run(
        `INSERT INTO p_roadmap_tasks (
          id, org_id, stage_id, title, description, completed, position, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        String(t.org_id),
        String(t.stage_id),
        String(t.title ?? ""),
        String(t.description ?? ""),
        t.completed ? 1 : 0,
        normalizePosition(t.position),
        createdAt,
        updatedAt,
      );
    }

    return { stages: stages.length, tasks: tasks.length };
  },
};
