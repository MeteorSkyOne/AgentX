import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SqlitePluginDatabase, type V1PluginMigratorContext } from "@agentx/plugin-sdk";
import { ROADMAP_MIGRATIONS, RoadmapStore, roadmapV1Migrator } from "../src/server/index.ts";

function makeCtx(
  tables: Record<string, Record<string, unknown>[]>,
  pluginDb: SqlitePluginDatabase,
  warnings: string[],
): V1PluginMigratorContext {
  return {
    tableExists: (name) => name in tables,
    readTable: (name) => tables[name] ?? [],
    pluginDb,
    parseTimestamp: (raw) => Date.parse(String(raw)),
    parseOptionalTimestamp: (raw) => (raw ? Date.parse(String(raw)) : null),
    warn: (msg) => warnings.push(msg),
  };
}

describe("roadmapV1Migrator (RFC-002 TDD)", () => {
  test("migrates stages and tasks with status normalization and preserves store compatibility", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const pluginDb = new SqlitePluginDatabase(sqlite);
    const warnings: string[] = [];

    try {
      const counts = roadmapV1Migrator.migrate(
        makeCtx(
          {
            roadmap_stages: [
              {
                id: "stg_1",
                org_id: "org_1",
                project_id: "prj_1",
                name: "Phase 1",
                description: "Setup",
                status: "done",
                position: 0,
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-02T00:00:00Z",
              },
              {
                id: "stg_2",
                org_id: "org_1",
                project_id: "prj_1",
                name: "Phase 2",
                description: "Build",
                status: "planned",
                position: 1,
                created_at: "2026-01-03T00:00:00Z",
                updated_at: "2026-01-04T00:00:00Z",
              },
            ],
            roadmap_tasks: [
              {
                id: "tsk_1",
                org_id: "org_1",
                stage_id: "stg_1",
                title: "Init repo",
                description: "Create monorepo",
                completed: 1,
                position: 0,
                created_at: "2026-01-01T01:00:00Z",
                updated_at: "2026-01-01T02:00:00Z",
              },
              {
                id: "tsk_2",
                org_id: "org_1",
                stage_id: "stg_2",
                title: "Ship v2",
                description: "",
                completed: 0,
                position: 0,
                created_at: "2026-01-03T01:00:00Z",
                updated_at: "2026-01-03T01:00:00Z",
              },
            ],
          },
          pluginDb,
          warnings,
        ),
      );

      expect(counts).toEqual({ stages: 2, tasks: 2 });
      expect(warnings.some((w) => w.includes('unknown status "planned"'))).toBe(true);

      // Re-running plugin startup migrate() must be idempotent with zero namespace/version conflict
      const sql = pluginDb.forPlugin("roadmap");
      sql.migrate(ROADMAP_MIGRATIONS);
      const store = new RoadmapStore(sql);
      const stages = store.listProjectRoadmap("prj_1", "org_1");
      expect(stages).toHaveLength(2);
      expect(stages[0]?.stage.status).toBe("completed");
      expect(stages[0]?.tasks[0]?.completed).toBe(true);
      expect(stages[1]?.stage.status).toBe("active");
      expect(stages[1]?.tasks[0]?.completed).toBe(false);
    } finally {
      sqlite.close();
    }
  });
});
