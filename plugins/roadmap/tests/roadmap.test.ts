import { describe, expect, test } from "bun:test";
import type { AuthServiceContract, ChatServiceContract, Project, User } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import type { ProjectRoadmapResponse, RoadmapStage, RoadmapTask } from "../src/schema.ts";
import { roadmapPlugin } from "../src/server/index.ts";

function createHarness(options: {
  projects: Project[];
  memberships: Record<string, string[]>;
  activeUser: { current: User | null };
}) {
  const host = createTestHost();
  const prjMap = new Map(options.projects.map((p) => [p.id, p]));

  const chatStub: ChatServiceContract = {
    getWorkspace: () => null,
    listWorkspaces: () => [],
    getProject: (id) => prjMap.get(id) ?? null,
    listProjects: (orgId) => options.projects.filter((p) => p.orgId === orgId),
    getChannel: () => null,
    listChannels: () => [],
    getThread: () => null,
    listThreads: () => [],
    resolveConversationOrgId: () => null,
    resolveConversationProject: () => null,
  };

  const authStub: AuthServiceContract = {
    isOrgMember: (userId, orgId) => (options.memberships[userId] ?? []).includes(orgId),
    listOrganizationsForUser: () => [],
  };

  host.engine.provideHostService("chat", chatStub);
  host.engine.provideHostService("auth", authStub);
  host.register(roadmapPlugin);

  const app = new Hono<{ Variables: { user?: User } }>();
  app.use("/api/plugins/*", async (c, next) => {
    if (options.activeUser.current) {
      c.set("user", options.activeUser.current);
    }
    await next();
  });
  app.route("/api/plugins", host.routers.createDispatcher());

  return { host, app };
}

describe("@agentx/plugin-roadmap (North Star #1 TDD)", () => {
  test("supports full stage/task CRUD, reorder validation, cross-stage move, cascade delete, org isolation, and LIFO stop", async () => {
    const now = Date.now();
    const alice: User = {
      id: "usr_a",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const bob: User = {
      id: "usr_b",
      username: "bob",
      displayName: "Bob",
      createdAt: now,
      updatedAt: now,
    };
    const projA1: Project = {
      id: "prj_a1",
      orgId: "org_a",
      name: "Alpha",
      workspaceId: "ws_a",
      createdBy: alice.id,
      createdAt: now,
      updatedAt: now,
    };
    const projA2: Project = {
      id: "prj_a2",
      orgId: "org_a",
      name: "Beta",
      workspaceId: "ws_a",
      createdBy: alice.id,
      createdAt: now,
      updatedAt: now,
    };
    const projB: Project = {
      id: "prj_b",
      orgId: "org_b",
      name: "Bob Project",
      workspaceId: "ws_b",
      createdBy: bob.id,
      createdAt: now,
      updatedAt: now,
    };

    const activeUser: { current: User | null } = { current: null };
    const { host, app } = createHarness({
      projects: [projA1, projA2, projB],
      memberships: { usr_a: ["org_a"], usr_b: ["org_b"] },
      activeUser,
    });
    const jsonHeaders = { "content-type": "application/json" };

    try {
      await host.start();

      // 1. Unauthenticated -> 401
      const unauth = await app.request("/api/plugins/roadmap/projects/prj_a1");
      expect(unauth.status).toBe(401);

      // 2. Authenticate as Alice; empty roadmap initially
      activeUser.current = alice;
      const emptyRes = await app.request("/api/plugins/roadmap/projects/prj_a1");
      expect(emptyRes.status).toBe(200);
      expect(await emptyRes.json()).toEqual({ projectId: "prj_a1", stages: [] });

      // 3. Create two stages in prj_a1 and one in prj_a2
      const s1Res = await app.request("/api/plugins/roadmap/projects/prj_a1/stages", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "  Milestone 1  ", description: "  Core setup " }),
      });
      expect(s1Res.status).toBe(201);
      const s1 = ((await s1Res.json()) as { stage: RoadmapStage }).stage;
      expect(s1.id.startsWith("rms_")).toBe(true);
      expect(s1.name).toBe("Milestone 1");
      expect(s1.description).toBe("Core setup");
      expect(s1.status).toBe("active");
      expect(s1.position).toBe(0);

      const s2Res = await app.request("/api/plugins/roadmap/projects/prj_a1/stages", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Milestone 2" }),
      });
      expect(s2Res.status).toBe(201);
      const s2 = ((await s2Res.json()) as { stage: RoadmapStage }).stage;
      expect(s2.position).toBe(1);

      const otherProjStageRes = await app.request("/api/plugins/roadmap/projects/prj_a2/stages", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Other Project Stage" }),
      });
      const otherProjStage = ((await otherProjStageRes.json()) as { stage: RoadmapStage }).stage;

      // Blank stage name -> 400
      const blankStageRes = await app.request("/api/plugins/roadmap/projects/prj_a1/stages", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "   " }),
      });
      expect(blankStageRes.status).toBe(400);

      // 4. Reorder stages: reject duplicates & cross-project IDs, accept valid reorder
      const dupReorder = await app.request("/api/plugins/roadmap/projects/prj_a1/stages/reorder", {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({ ids: [s1.id, s1.id] }),
      });
      expect(dupReorder.status).toBe(400);

      const crossProjReorder = await app.request(
        "/api/plugins/roadmap/projects/prj_a1/stages/reorder",
        {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ ids: [s2.id, otherProjStage.id] }),
        },
      );
      expect(crossProjReorder.status).toBe(400);

      const validStageReorder = await app.request(
        "/api/plugins/roadmap/projects/prj_a1/stages/reorder",
        {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ ids: [s2.id, s1.id] }),
        },
      );
      expect(validStageReorder.status).toBe(200);
      const reorderedStages = ((await validStageReorder.json()) as { stages: RoadmapStage[] })
        .stages;
      expect(reorderedStages.map((s) => s.id)).toEqual([s2.id, s1.id]);
      expect(reorderedStages.map((s) => s.position)).toEqual([0, 1]);

      // 5. Update stage name & status
      const patchStageRes = await app.request(`/api/plugins/roadmap/stages/${s1.id}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Milestone 1 (Done)", status: "completed" }),
      });
      expect(patchStageRes.status).toBe(200);
      const patchedStage = ((await patchStageRes.json()) as { stage: RoadmapStage }).stage;
      expect(patchedStage.name).toBe("Milestone 1 (Done)");
      expect(patchedStage.status).toBe("completed");

      // 6. Create tasks, toggle, reorder, and move across stages within same project
      const t1Res = await app.request(`/api/plugins/roadmap/stages/${s2.id}/tasks`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: "Task A", description: "First" }),
      });
      expect(t1Res.status).toBe(201);
      const t1 = ((await t1Res.json()) as { task: RoadmapTask }).task;
      expect(t1.id.startsWith("rmt_")).toBe(true);
      expect(t1.completed).toBe(false);
      expect(t1.position).toBe(0);

      const t2Res = await app.request(`/api/plugins/roadmap/stages/${s2.id}/tasks`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: "Task B" }),
      });
      expect(t2Res.status).toBe(201);
      const t2 = ((await t2Res.json()) as { task: RoadmapTask }).task;
      expect(t2.position).toBe(1);

      const toggleRes = await app.request(`/api/plugins/roadmap/tasks/${t1.id}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ completed: true, title: "Task A (Updated)" }),
      });
      expect(toggleRes.status).toBe(200);
      const toggled = ((await toggleRes.json()) as { task: RoadmapTask }).task;
      expect(toggled.completed).toBe(true);
      expect(toggled.title).toBe("Task A (Updated)");

      // Reorder tasks: reject unknown ID, accept valid reorder
      const badTaskReorder = await app.request(
        `/api/plugins/roadmap/stages/${s2.id}/tasks/reorder`,
        {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ ids: [t2.id, "rmt_missing"] }),
        },
      );
      expect(badTaskReorder.status).toBe(400);

      const okTaskReorder = await app.request(
        `/api/plugins/roadmap/stages/${s2.id}/tasks/reorder`,
        {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ ids: [t2.id, t1.id] }),
        },
      );
      expect(okTaskReorder.status).toBe(200);
      expect(
        ((await okTaskReorder.json()) as { tasks: RoadmapTask[] }).tasks.map((t) => t.id),
      ).toEqual([t2.id, t1.id]);

      // Cross-project task move -> 400; same-project move -> 200
      const crossProjMove = await app.request(`/api/plugins/roadmap/tasks/${t1.id}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ stageId: otherProjStage.id }),
      });
      expect(crossProjMove.status).toBe(400);

      const sameProjMove = await app.request(`/api/plugins/roadmap/tasks/${t1.id}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ stageId: s1.id }),
      });
      expect(sameProjMove.status).toBe(200);
      expect(((await sameProjMove.json()) as { task: RoadmapTask }).task.stageId).toBe(s1.id);

      // 7. Cross-org isolation: Bob gets 403 on Alice's project, stage, and task
      activeUser.current = bob;
      expect((await app.request("/api/plugins/roadmap/projects/prj_a1")).status).toBe(403);
      expect(
        (
          await app.request(`/api/plugins/roadmap/stages/${s1.id}`, {
            method: "PATCH",
            headers: jsonHeaders,
            body: JSON.stringify({ name: "Hijack" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(`/api/plugins/roadmap/tasks/${t1.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(403);

      // 8. Delete stage cascades to its child tasks
      activeUser.current = alice;
      const delStage = await app.request(`/api/plugins/roadmap/stages/${s1.id}`, {
        method: "DELETE",
      });
      expect(delStage.status).toBe(200);

      const roadmapAfterDel = (await (
        await app.request("/api/plugins/roadmap/projects/prj_a1")
      ).json()) as ProjectRoadmapResponse;
      expect(roadmapAfterDel.stages.map((e) => e.stage.id)).toEqual([s2.id]);
      expect(roadmapAfterDel.stages[0]?.tasks.map((t) => t.id)).toEqual([t2.id]);
      // Cascaded task t1 is gone (404)
      expect(
        (await app.request(`/api/plugins/roadmap/tasks/${t1.id}`, { method: "DELETE" })).status,
      ).toBe(404);

      // 9. Plugin reload is idempotent (migrations already recorded) and stop unwinds routes cleanly
      await host.engine.reloadPlugin("roadmap", roadmapPlugin);
      const afterReload = (await (
        await app.request("/api/plugins/roadmap/projects/prj_a1")
      ).json()) as ProjectRoadmapResponse;
      expect(afterReload.stages.map((e) => e.stage.id)).toEqual([s2.id]);

      await host.engine.stopPlugin("roadmap");
      expect((await app.request("/api/plugins/roadmap/projects/prj_a1")).status).toBe(404);
    } finally {
      await host.close();
    }
  });

  test("supports atomic single-item move API for stages and tasks with consecutive independent moves and org isolation", async () => {
    const now = Date.now();
    const alice: User = {
      id: "usr_a",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const bob: User = {
      id: "usr_b",
      username: "bob",
      displayName: "Bob",
      createdAt: now,
      updatedAt: now,
    };
    const projA: Project = {
      id: "prj_a",
      orgId: "org_a",
      name: "Alpha",
      workspaceId: "ws_a",
      createdBy: alice.id,
      createdAt: now,
      updatedAt: now,
    };
    const activeUser: { current: User | null } = { current: alice };
    const { host, app } = createHarness({
      projects: [projA],
      memberships: { usr_a: ["org_a"], usr_b: ["org_b"] },
      activeUser,
    });
    const jsonHeaders = { "content-type": "application/json" };

    try {
      await host.start();

      // Create 4 stages: A, B, C, D
      const createdStages: RoadmapStage[] = [];
      for (const name of ["A", "B", "C", "D"]) {
        const res = await app.request("/api/plugins/roadmap/projects/prj_a/stages", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ name }),
        });
        expect(res.status).toBe(201);
        createdStages.push(((await res.json()) as { stage: RoadmapStage }).stage);
      }
      const [sA, sB, sC, sD] = createdStages as [
        RoadmapStage,
        RoadmapStage,
        RoadmapStage,
        RoadmapStage,
      ];

      // Consecutive independent moves: B up, then D up -> B, A, D, C
      const moveB = await app.request(`/api/plugins/roadmap/stages/${sB.id}/move`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ direction: "up" }),
      });
      expect(moveB.status).toBe(200);
      expect(
        ((await moveB.json()) as { stages: RoadmapStage[] }).stages.map((s) => s.name),
      ).toEqual(["B", "A", "C", "D"]);

      const moveD = await app.request(`/api/plugins/roadmap/stages/${sD.id}/move`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ direction: "up" }),
      });
      expect(moveD.status).toBe(200);
      expect(
        ((await moveD.json()) as { stages: RoadmapStage[] }).stages.map((s) => s.name),
      ).toEqual(["B", "A", "D", "C"]);

      // Boundary no-ops keep order stable
      const topNoop = await app.request(`/api/plugins/roadmap/stages/${sB.id}/move`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ direction: "up" }),
      });
      expect(topNoop.status).toBe(200);
      expect(
        ((await topNoop.json()) as { stages: RoadmapStage[] }).stages.map((s) => s.name),
      ).toEqual(["B", "A", "D", "C"]);

      const bottomNoop = await app.request(`/api/plugins/roadmap/stages/${sC.id}/move`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ direction: "down" }),
      });
      expect(bottomNoop.status).toBe(200);
      expect(
        ((await bottomNoop.json()) as { stages: RoadmapStage[] }).stages.map((s) => s.name),
      ).toEqual(["B", "A", "D", "C"]);

      // Tasks T1..T4 in stage A: T2 up, T4 up -> T2, T1, T4, T3
      const createdTasks: RoadmapTask[] = [];
      for (const title of ["T1", "T2", "T3", "T4"]) {
        const res = await app.request(`/api/plugins/roadmap/stages/${sA.id}/tasks`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ title }),
        });
        expect(res.status).toBe(201);
        createdTasks.push(((await res.json()) as { task: RoadmapTask }).task);
      }
      const [, t2, , t4] = createdTasks as [RoadmapTask, RoadmapTask, RoadmapTask, RoadmapTask];

      expect(
        (
          await app.request(`/api/plugins/roadmap/tasks/${t2.id}/move`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ direction: "up" }),
          })
        ).status,
      ).toBe(200);

      const moveT4 = await app.request(`/api/plugins/roadmap/tasks/${t4.id}/move`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ direction: "up" }),
      });
      expect(moveT4.status).toBe(200);
      expect(((await moveT4.json()) as { tasks: RoadmapTask[] }).tasks.map((t) => t.title)).toEqual(
        ["T2", "T1", "T4", "T3"],
      );

      // Invalid direction -> 400; cross-org -> 403; unknown -> 404
      expect(
        (
          await app.request(`/api/plugins/roadmap/stages/${sA.id}/move`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ direction: "left" }),
          })
        ).status,
      ).toBe(400);

      activeUser.current = bob;
      expect(
        (
          await app.request(`/api/plugins/roadmap/stages/${sA.id}/move`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ direction: "down" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(`/api/plugins/roadmap/tasks/${t2.id}/move`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ direction: "down" }),
          })
        ).status,
      ).toBe(403);

      activeUser.current = alice;
      expect(
        (
          await app.request("/api/plugins/roadmap/stages/rms_missing/move", {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ direction: "up" }),
          })
        ).status,
      ).toBe(404);
    } finally {
      await host.close();
    }
  });

  test("enforces unified 500-item stage/task capacity caps aligned with bulk reorder while keeping single-item move unbounded", async () => {
    const now = Date.now();
    const alice: User = {
      id: "usr_a",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const projA: Project = {
      id: "prj_cap",
      orgId: "org_a",
      name: "Cap",
      workspaceId: "ws_a",
      createdBy: alice.id,
      createdAt: now,
      updatedAt: now,
    };
    const activeUser: { current: User | null } = { current: alice };
    const { host, app } = createHarness({
      projects: [projA],
      memberships: { usr_a: ["org_a"] },
      activeUser,
    });
    const jsonHeaders = { "content-type": "application/json" };

    try {
      await host.start();
      const sql = host.db.forPlugin("roadmap");

      // Seed 499 stages directly, then create 500th via API (201)
      const stageIds: string[] = [];
      sql.transaction((tx) => {
        for (let i = 0; i < 499; i++) {
          const id = `rms_seed_${String(i).padStart(4, "0")}`;
          stageIds.push(id);
          tx.run(
            `INSERT INTO p_roadmap_stages (id, org_id, project_id, name, description, status, position, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', 'active', ?, ?, ?)`,
            id,
            "org_a",
            "prj_cap",
            `Stage ${i}`,
            i,
            now,
            now,
          );
        }
      });

      const s500Res = await app.request("/api/plugins/roadmap/projects/prj_cap/stages", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Stage 499" }),
      });
      expect(s500Res.status).toBe(201);
      const s500 = ((await s500Res.json()) as { stage: RoadmapStage }).stage;
      stageIds.push(s500.id);

      // 501st stage is rejected with 409 stage_limit_reached
      const s501Res = await app.request("/api/plugins/roadmap/projects/prj_cap/stages", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Stage 500 Overflow" }),
      });
      expect(s501Res.status).toBe(409);

      // Bulk reorder of all 500 stages succeeds (200)
      const reorder500 = await app.request("/api/plugins/roadmap/projects/prj_cap/stages/reorder", {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({ ids: [...stageIds].reverse() }),
      });
      expect(reorder500.status).toBe(200);

      // Seed 499 tasks in stage 0, create 500th via API (201), 501st rejected (409)
      const firstStageId = stageIds[0] ?? "";
      const secondStageId = stageIds[1] ?? "";
      const taskIds: string[] = [];
      sql.transaction((tx) => {
        for (let i = 0; i < 499; i++) {
          const id = `rmt_seed_${String(i).padStart(4, "0")}`;
          taskIds.push(id);
          tx.run(
            `INSERT INTO p_roadmap_tasks (id, org_id, stage_id, title, description, completed, position, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', 0, ?, ?, ?)`,
            id,
            "org_a",
            firstStageId,
            `Task ${i}`,
            i,
            now,
            now,
          );
        }
      });

      const t500Res = await app.request(`/api/plugins/roadmap/stages/${firstStageId}/tasks`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: "Task 499" }),
      });
      expect(t500Res.status).toBe(201);
      const t500 = ((await t500Res.json()) as { task: RoadmapTask }).task;
      taskIds.push(t500.id);

      const t501Res = await app.request(`/api/plugins/roadmap/stages/${firstStageId}/tasks`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: "Task Overflow" }),
      });
      expect(t501Res.status).toBe(409);

      // Bulk reorder of all 500 tasks succeeds (200)
      const reorderTasks500 = await app.request(
        `/api/plugins/roadmap/stages/${firstStageId}/tasks/reorder`,
        {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ ids: [...taskIds].reverse() }),
        },
      );
      expect(reorderTasks500.status).toBe(200);

      // Cross-stage move into a full 500-task stage is rejected with 409
      const otherTaskRes = await app.request(`/api/plugins/roadmap/stages/${secondStageId}/tasks`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: "Task in stage 2" }),
      });
      expect(otherTaskRes.status).toBe(201);
      const otherTask = ((await otherTaskRes.json()) as { task: RoadmapTask }).task;

      const moveIntoFull = await app.request(`/api/plugins/roadmap/tasks/${otherTask.id}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ stageId: firstStageId }),
      });
      expect(moveIntoFull.status).toBe(409);

      // Even if a migrated DB has >500 stages, single-item atomic move still succeeds (200)
      sql.run(
        `INSERT INTO p_roadmap_stages (id, org_id, project_id, name, description, status, position, created_at, updated_at)
         VALUES ('rms_legacy_501', 'org_a', 'prj_cap', 'Legacy 501', '', 'active', 500, ?, ?)`,
        now,
        now,
      );
      const legacyMove = await app.request("/api/plugins/roadmap/stages/rms_legacy_501/move", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ direction: "up" }),
      });
      expect(legacyMove.status).toBe(200);
      const movedLegacy = ((await legacyMove.json()) as { stages: RoadmapStage[] }).stages;
      expect(movedLegacy.length).toBe(501);
      expect(movedLegacy[499]?.id).toBe("rms_legacy_501");
    } finally {
      await host.close();
    }
  });
});
