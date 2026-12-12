import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import roadmapPlugin from "@agentx/plugin-roadmap";
import { createRoadmapClient, registerRoadmapWebPlugin } from "@agentx/plugin-roadmap/web";
import { useSlotStore } from "@agentx/web-core";
import { assembleAgentX } from "../src/cli.ts";

describe("M3 Batch 1: Kernel + @agentx/plugin-roadmap full-stack integration (TDD)", () => {
  test("persists roadmap stages & tasks in p_roadmap_* SQLite tables across restarts/reloads, enforces org isolation, and mounts UI slot", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-roadmap-int-"));
    const dbPath = join(tmpDir, "agentx.db");

    const kernel = await assembleAgentX({ dbPath, setupToken: "setup-roadmap-int" });

    let projectId = "";
    let stage1Id = "";
    let stage2Id = "";
    let task1Id = "";
    let aliceToken = "";
    let bobToken = "";

    try {
      const started = await kernel.start();
      expect(started.failed).toEqual([]);
      const server = kernel.listen(0, "127.0.0.1");
      const baseUrl = `http://127.0.0.1:${server.port}`;

      // 1. Setup Alice (Org A) and Bob (Org B)
      const {
        user: alice,
        org: orgA,
        token: tokenA,
      } = await kernel.auth.setupAdmin({
        setupToken: "setup-roadmap-int",
        username: "alice",
        password: "alice-password-123",
        displayName: "Alice",
      });
      aliceToken = tokenA;

      const wsA = kernel.chat.createWorkspace({
        orgId: orgA.id,
        name: "WS A",
        path: tmpDir,
        createdBy: alice.id,
      });
      const projA = kernel.chat.createProject({
        orgId: orgA.id,
        name: "Project Alpha",
        workspaceId: wsA.id,
        createdBy: alice.id,
      });
      projectId = projA.id;

      const now = Date.now();
      const hashB = await Bun.password.hash("bob-password-123", { algorithm: "bcrypt", cost: 4 });
      kernel.db.sqlite.run(
        "INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ["org_b_rm", "Org B", now, now],
      );
      kernel.db.sqlite.run(
        "INSERT INTO users (id, username, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        ["usr_b_rm", "bob", "Bob", hashB, now, now],
      );
      kernel.db.sqlite.run(
        "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
        ["org_b_rm", "usr_b_rm", "owner", now],
      );
      bobToken = (await kernel.auth.login("bob", "bob-password-123")).token;

      // 2. Typed Hono RPC client for @agentx/plugin-roadmap
      const aliceClient = createRoadmapClient(`${baseUrl}/api/plugins/roadmap`, aliceToken);
      const bobClient = createRoadmapClient(`${baseUrl}/api/plugins/roadmap`, bobToken);

      const s1Res = await aliceClient.projects[":projectId"].stages.$post({
        param: { projectId },
        json: { name: "Phase 1", description: "Foundation" },
      });
      expect(s1Res.status).toBe(201);
      stage1Id = (await s1Res.json()).stage.id;

      const s2Res = await aliceClient.projects[":projectId"].stages.$post({
        param: { projectId },
        json: { name: "Phase 2" },
      });
      expect(s2Res.status).toBe(201);
      stage2Id = (await s2Res.json()).stage.id;

      // Create task and toggle completed
      const t1Res = await aliceClient.stages[":stageId"].tasks.$post({
        param: { stageId: stage1Id },
        json: { title: "Ship plugin DB" },
      });
      expect(t1Res.status).toBe(201);
      task1Id = (await t1Res.json()).task.id;

      const toggleRes = await aliceClient.tasks[":taskId"].$patch({
        param: { taskId: task1Id },
        json: { completed: true },
      });
      expect(toggleRes.status).toBe(200);
      expect((await toggleRes.json()).task.completed).toBe(true);

      // Reorder stages via RPC
      const reorderRes = await aliceClient.projects[":projectId"].stages.reorder.$put({
        param: { projectId },
        json: { ids: [stage2Id, stage1Id] },
      });
      expect(reorderRes.status).toBe(200);
      expect((await reorderRes.json()).stages.map((s) => s.id)).toEqual([stage2Id, stage1Id]);

      // Verify SQLite table namespace (`p_roadmap_stages`, `p_roadmap_tasks`)
      const tables = kernel.db.sqlite
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'p_roadmap_%' ORDER BY name",
        )
        .all();
      expect(tables.map((t) => t.name)).toEqual(["p_roadmap_stages", "p_roadmap_tasks"]);

      // 3. Cross-org isolation: Bob gets 403 on Alice's project, stage, and task
      expect((await bobClient.projects[":projectId"].$get({ param: { projectId } })).status).toBe(
        403,
      );
      expect(
        (
          await bobClient.stages[":stageId"].$patch({
            param: { stageId: stage1Id },
            json: { status: "completed" },
          })
        ).status,
      ).toBe(403);
      expect(
        (await bobClient.tasks[":taskId"].$delete({ param: { taskId: task1Id } })).status,
      ).toBe(403);

      // 4. Reload plugin cleanly -> migrations stay idempotent & persisted data remains intact
      await kernel.engine.reloadPlugin("roadmap", roadmapPlugin);
      const afterReloadRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId },
      });
      expect(afterReloadRes.status).toBe(200);
      const afterReload = await afterReloadRes.json();
      expect(afterReload.stages.map((e) => e.stage.id)).toEqual([stage2Id, stage1Id]);
      expect(afterReload.stages[1]?.tasks[0]?.completed).toBe(true);

      // 5. UI Slot registration & LIFO disposer
      useSlotStore.getState().clear();
      const disposeSlot = registerRoadmapWebPlugin({
        registerSlot: (slotId, entry) => useSlotStore.getState().register(slotId, entry),
      });
      try {
        expect(
          useSlotStore
            .getState()
            .getSlot("nav.projectViews")
            .some((v) => v.id === "roadmap"),
        ).toBe(true);
      } finally {
        await disposeSlot();
      }
      expect(
        useSlotStore
          .getState()
          .getSlot("nav.projectViews")
          .some((v) => v.id === "roadmap"),
      ).toBe(false);

      // 6. Shutdown seals pluginDb cleanly
      await kernel.shutdown();
      expect(kernel.pluginDb.isClosed).toBe(true);

      // 7. Re-open fresh Kernel on the SAME SQLite file -> persisted roadmap survives full restart!
      const kernel2 = createKernel({ dbPath });
      kernel2.engine.register(roadmapPlugin);
      try {
        await kernel2.start();
        const server2 = kernel2.listen(0, "127.0.0.1");
        const client2 = createRoadmapClient(
          `http://127.0.0.1:${server2.port}/api/plugins/roadmap`,
          aliceToken,
        );
        const persistedRes = await client2.projects[":projectId"].$get({ param: { projectId } });
        expect(persistedRes.status).toBe(200);
        const persisted = await persistedRes.json();
        expect(persisted.stages.map((e) => e.stage.name)).toEqual(["Phase 2", "Phase 1"]);
        expect(persisted.stages[1]?.tasks[0]?.title).toBe("Ship plugin DB");
        expect(persisted.stages[1]?.tasks[0]?.completed).toBe(true);
      } finally {
        await kernel2.shutdown();
      }
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
