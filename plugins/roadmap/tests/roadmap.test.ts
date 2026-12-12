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
});
