import { describe, expect, test } from "bun:test";
import type { AuthServiceContract, ChatServiceContract, Project, User } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import { DIAGRAMS_PLUGIN_ID, type DiagramRecord, MAX_DIAGRAMS_PER_PROJECT } from "../src/schema.ts";
import { createDiagramsPlugin } from "../src/server/index.ts";
import { mergeDiagramMonotonic } from "../src/web/editor-sync.ts";
import {
  clearInFlightDiagramSaveIfOp,
  clearSelfSavedVersionTransitions,
  getInFlightDiagramSave,
  nextDiagramEditChainId,
  nextDiagramSaveOpId,
  notifyDiagramsMutationSettled,
  recordSelfSavedVersionTransition,
  resetDiagramsWebState,
  resolveExpectedVersionFromBase,
  setInFlightDiagramSave,
  setPendingFailedDiagramSave,
  subscribeDiagramsMutationSettled,
  syncDiagramsAuthScope,
  takePendingFailedDiagramSave,
} from "../src/web/queue.ts";

function makeTestHarness() {
  const host = createTestHost();
  const alice: User = {
    id: "usr_alice",
    username: "alice",
    displayName: "Alice",
    createdAt: 1,
    updatedAt: 1,
  };
  const bob: User = {
    id: "usr_bob",
    username: "bob",
    displayName: "Bob",
    createdAt: 1,
    updatedAt: 1,
  };

  const projects = new Map<string, Project>([
    [
      "prj_a",
      {
        id: "prj_a",
        orgId: "org_a",
        name: "Project A",
        workspaceId: "ws_a",
        createdBy: alice.id,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [
      "prj_b",
      {
        id: "prj_b",
        orgId: "org_b",
        name: "Project B",
        workspaceId: "ws_b",
        createdBy: bob.id,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  ]);

  const auth: AuthServiceContract = {
    isOrgMember: (userId, orgId) =>
      (userId === alice.id && orgId === "org_a") || (userId === bob.id && orgId === "org_b"),
    listOrganizationsForUser: (userId) =>
      userId === alice.id
        ? [{ id: "org_a", name: "Org A", role: "owner", createdAt: 1, updatedAt: 1 }]
        : userId === bob.id
          ? [{ id: "org_b", name: "Org B", role: "owner", createdAt: 1, updatedAt: 1 }]
          : [],
  };

  const chat = {
    getProject: (id: string) => projects.get(id) ?? null,
    listProjects: (orgId: string) => Array.from(projects.values()).filter((p) => p.orgId === orgId),
  } as unknown as ChatServiceContract;

  host.engine.provideHostService("auth", auth);
  host.engine.provideHostService("chat", chat);

  let currentUser: User | null = alice;
  const app = new Hono<{ Variables: { user?: User } }>();
  app.use("/api/plugins/*", async (c, next) => {
    if (currentUser) c.set("user", currentUser);
    await next();
  });
  app.route("/api/plugins", host.routers.createDispatcher());

  const req = (path: string, init: RequestInit = {}, user: User | null = alice) => {
    currentUser = user;
    return app.request(`http://localhost/api/plugins/${DIAGRAMS_PLUGIN_ID}${path}`, init);
  };

  return { host, alice, bob, req };
}

describe("@agentx/plugin-diagrams isolated host tests (North Star #1 TDD)", () => {
  test("supports full CRUD, optimistic version conflict 409, org/project isolation, render endpoint, and clean LIFO unload", async () => {
    const { host, alice, bob, req } = makeTestHarness();
    let now = 10_000;
    host.register(createDiagramsPlugin({ now: () => now++ }));
    const startRes = await host.start();
    expect(startRes.failed).toHaveLength(0);

    // 1. Unauthenticated rejected with 401
    const unauthRes = await req("/projects/prj_a/diagrams", {}, null);
    expect(unauthRes.status).toBe(401);

    // 2. Create diagram in Org A project
    const createRes = await req(
      "/projects/prj_a/diagrams",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Architecture",
          format: "mermaid",
          description: "Core microkernel",
          source: "flowchart TD\n  Kernel --> Plugin",
        }),
      },
      alice,
    );
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { diagram: DiagramRecord }).diagram;
    expect(created.version).toBe(1);
    expect(created.orgId).toBe("org_a");
    expect(created.projectId).toBe("prj_a");

    // 3. Cross-org isolation: Bob gets 404 on list, get, patch, delete, and project-scoped render
    expect((await req("/projects/prj_a/diagrams", {}, bob)).status).toBe(404);
    expect(
      (
        await req(
          "/projects/prj_a/diagrams",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              title: "Hijack",
              format: "mermaid",
              source: "flowchart TD\n A-->B",
            }),
          },
          bob,
        )
      ).status,
    ).toBe(404);
    expect((await req(`/diagrams/${created.id}`, {}, bob)).status).toBe(404);
    expect(
      (
        await req(
          `/diagrams/${created.id}`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "Pwned" }),
          },
          bob,
        )
      ).status,
    ).toBe(404);
    expect((await req(`/diagrams/${created.id}`, { method: "DELETE" }, bob)).status).toBe(404);
    expect(
      (
        await req(
          "/render",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              format: "mermaid",
              source: "flowchart TD\n A-->B",
              projectId: "prj_a",
            }),
          },
          bob,
        )
      ).status,
    ).toBe(404);

    // 4. Optimistic concurrency: matching expectedVersion succeeds, stale expectedVersion returns 409 + current
    const patchOk = await req(
      `/diagrams/${created.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "flowchart LR\n  Kernel --> SDK --> Plugin",
          expectedVersion: 1,
        }),
      },
      alice,
    );
    expect(patchOk.status).toBe(200);
    const updated = ((await patchOk.json()) as { diagram: DiagramRecord }).diagram;
    expect(updated.version).toBe(2);

    const patchConflict = await req(
      `/diagrams/${created.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "flowchart TD\n  Stale --> Write",
          expectedVersion: 1,
        }),
      },
      alice,
    );
    expect(patchConflict.status).toBe(409);
    const conflictBody = (await patchConflict.json()) as { error: string; current: DiagramRecord };
    expect(conflictBody.error).toBe("version_conflict");
    expect(conflictBody.current.version).toBe(2);

    // 5. Render valid & invalid Mermaid
    const renderOk = await req(
      "/render",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          format: "mermaid",
          source: updated.source,
          projectId: "prj_a",
        }),
      },
      alice,
    );
    expect(renderOk.status).toBe(200);
    const rendered = (await renderOk.json()) as { format: string; svg: string; cached: boolean };
    expect(rendered.svg).toContain("<svg");
    expect(rendered.svg).toContain("Kernel");

    const renderBad = await req(
      "/render",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "mermaid", source: "garbage ???" }),
      },
      alice,
    );
    expect(renderBad.status).toBe(400);

    // 6. Delete + verify gone
    const delRes = await req(`/diagrams/${created.id}`, { method: "DELETE" }, alice);
    expect(delRes.status).toBe(200);
    expect((await req(`/diagrams/${created.id}`, {}, alice)).status).toBe(404);

    // 7. Stop plugin -> LIFO route cleanup returns 404
    await host.close();
    expect((await req("/projects/prj_a/diagrams", {}, alice)).status).toBe(404);
  });

  test("enforces MAX_DIAGRAMS_PER_PROJECT capacity limit and query validation", async () => {
    const { host, alice, req } = makeTestHarness();
    host.register(createDiagramsPlugin());
    await host.start();

    expect((await req("/projects/prj_a/diagrams?limit=0", {}, alice)).status).toBe(400);
    expect((await req("/projects/prj_a/diagrams?offset=-1", {}, alice)).status).toBe(400);
    expect((await req("/projects/prj_a/diagrams?offset=abc", {}, alice)).status).toBe(400);
    expect((await req("/projects/prj_a/diagrams?format=dot", {}, alice)).status).toBe(400);

    for (let i = 0; i < MAX_DIAGRAMS_PER_PROJECT; i++) {
      const res = await req(
        "/projects/prj_a/diagrams",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: `D${i}`,
            format: i % 2 === 0 ? "mermaid" : "d2",
            source: "flowchart TD\n  A --> B",
          }),
        },
        alice,
      );
      expect(res.status).toBe(201);
    }

    const overflow = await req(
      "/projects/prj_a/diagrams",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Overflow",
          format: "mermaid",
          source: "flowchart TD\n  A --> B",
        }),
      },
      alice,
    );
    expect(overflow.status).toBe(409);

    // P2 #1: Pagination covers all 200 diagrams via limit + offset + hasMore
    const page1Res = await req("/projects/prj_a/diagrams?limit=100&offset=0", {}, alice);
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      diagrams: DiagramRecord[];
      totalCount: number;
      offset: number;
      hasMore: boolean;
    };
    expect(page1.diagrams).toHaveLength(100);
    expect(page1.totalCount).toBe(MAX_DIAGRAMS_PER_PROJECT);
    expect(page1.offset).toBe(0);
    expect(page1.hasMore).toBe(true);

    const page2Res = await req("/projects/prj_a/diagrams?limit=100&offset=100", {}, alice);
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as {
      diagrams: DiagramRecord[];
      totalCount: number;
      offset: number;
      hasMore: boolean;
    };
    expect(page2.diagrams).toHaveLength(100);
    expect(page2.totalCount).toBe(MAX_DIAGRAMS_PER_PROJECT);
    expect(page2.offset).toBe(100);
    expect(page2.hasMore).toBe(false);

    const allIds = new Set([...page1.diagrams, ...page2.diagrams].map((d) => d.id));
    expect(allIds.size).toBe(MAX_DIAGRAMS_PER_PROJECT);

    const onlyMermaid = await req(
      "/projects/prj_a/diagrams?format=mermaid&limit=10&offset=95",
      {},
      alice,
    );
    expect(onlyMermaid.status).toBe(200);
    const listData = (await onlyMermaid.json()) as {
      diagrams: DiagramRecord[];
      totalCount: number;
      offset: number;
      hasMore: boolean;
    };
    expect(listData.diagrams).toHaveLength(5);
    expect(listData.totalCount).toBe(MAX_DIAGRAMS_PER_PROJECT / 2);
    expect(listData.offset).toBe(95);
    expect(listData.hasMore).toBe(false);

    await host.close();
  });

  test("P1 #1 (R1) & P1 #2 (R3): self-save transition chain is strictly scoped to editChainId and tracks in-flight saves per opId", () => {
    resetDiagramsWebState();
    syncDiagramsAuthScope("tok_a");

    const chain1 = nextDiagramEditChainId();
    const chain2 = nextDiagramEditChainId();

    // No own saves yet -> baseVersion 1 stays 1 (external bump to v2 triggers 409!)
    expect(resolveExpectedVersionFromBase("tok_a", "prj_a", "dgm_1", chain1, 1)).toBe(1);

    // Confirm own consecutive saves 1 -> 2 -> 3 on chain1
    recordSelfSavedVersionTransition("tok_a", "prj_a", "dgm_1", chain1, 1, 2);
    expect(resolveExpectedVersionFromBase("tok_a", "prj_a", "dgm_1", chain1, 1)).toBe(2);
    recordSelfSavedVersionTransition("tok_a", "prj_a", "dgm_1", chain1, 2, 3);
    expect(resolveExpectedVersionFromBase("tok_a", "prj_a", "dgm_1", chain1, 1)).toBe(3);

    // Unrelated edit chain (e.g. stale snapshot or reopened diagram) MUST NOT inherit chain1's 1 -> 2 -> 3!
    expect(resolveExpectedVersionFromBase("tok_a", "prj_a", "dgm_1", chain2, 1)).toBe(1);

    // If external client bumped 3 -> 4 (no transition from 3), expected version stays 3 -> 409!
    expect(resolveExpectedVersionFromBase("tok_a", "prj_a", "dgm_1", chain1, 1)).toBe(3);

    // In-flight save tracking only clears when opId matches the latest registered save
    const op1 = nextDiagramSaveOpId();
    const op2 = nextDiagramSaveOpId();
    setInFlightDiagramSave("tok_a", "prj_a", "dgm_1", {
      opId: op1,
      chainId: chain1,
      baseVersion: 1,
      draft: { title: "A", format: "mermaid", description: "", source: "graph LR\nA-->B" },
    });
    setInFlightDiagramSave("tok_a", "prj_a", "dgm_1", {
      opId: op2,
      chainId: chain1,
      baseVersion: 1,
      draft: { title: "A2", format: "mermaid", description: "", source: "graph LR\nA-->C" },
    });
    clearInFlightDiagramSaveIfOp("tok_a", "prj_a", "dgm_1", op1);
    expect(getInFlightDiagramSave("tok_a", "prj_a", "dgm_1")?.opId).toBe(op2);
    clearInFlightDiagramSaveIfOp("tok_a", "prj_a", "dgm_1", op2);
    expect(getInFlightDiagramSave("tok_a", "prj_a", "dgm_1")).toBeUndefined();

    // Clear transitions on reload latest or delete
    clearSelfSavedVersionTransitions("tok_a", "prj_a", "dgm_1");
    expect(resolveExpectedVersionFromBase("tok_a", "prj_a", "dgm_1", chain1, 1)).toBe(1);

    // Auth scope switch wipes transitions
    recordSelfSavedVersionTransition("tok_a", "prj_a", "dgm_1", chain1, 1, 2);
    syncDiagramsAuthScope("tok_b");
    expect(resolveExpectedVersionFromBase("tok_a", "prj_a", "dgm_1", chain1, 1)).toBe(1);
    resetDiagramsWebState();
  });

  test("P1 #1 & P1 #2 (R4): monotonic list merge, typed cross-mount settlement events, and one-shot pending failed saves", () => {
    resetDiagramsWebState();
    syncDiagramsAuthScope("tok_a");

    const baseRec: DiagramRecord = {
      id: "dgm_1",
      orgId: "org_a",
      projectId: "prj_a",
      title: "Diag",
      format: "mermaid",
      source: "graph TD\nA-->B",
      description: "",
      version: 2,
      createdBy: "usr_a",
      updatedBy: "usr_a",
      createdAt: 1000,
      updatedAt: 2000,
    };
    const newerRec: DiagramRecord = {
      ...baseRec,
      source: "graph TD\nExternal-->V3",
      description: "External desc",
      version: 3,
      updatedAt: 3000,
    };

    // Monotonic merge refuses to downgrade v3 -> v2, but allows v2 -> v3
    const listV3 = mergeDiagramMonotonic([baseRec], newerRec, "");
    expect(listV3[0]?.version).toBe(3);
    expect(listV3[0]?.source).toBe("graph TD\nExternal-->V3");
    const afterStale = mergeDiagramMonotonic(listV3, baseRec, "");
    expect(afterStale[0]?.version).toBe(3);
    expect(afterStale[0]?.source).toBe("graph TD\nExternal-->V3");

    // Typed cross-mount settlement notifies subscribers and returns whether handled
    const chain = nextDiagramEditChainId();
    const op = nextDiagramSaveOpId();
    const received: string[] = [];
    const unsub = subscribeDiagramsMutationSettled("tok_a", "prj_a", (ev) => {
      received.push(ev.kind);
      if (ev.kind === "save_failed" && ev.chainId === chain) {
        return true;
      }
      return false;
    });
    const handledConflict = notifyDiagramsMutationSettled("tok_a", "prj_a", {
      kind: "save_failed",
      originMountId: 1,
      diagramId: "dgm_1",
      chainId: chain,
      opId: op,
      isConflict: true,
      message: "version conflict",
      current: newerRec,
    });
    expect(handledConflict).toBe(true);
    expect(received).toEqual(["save_failed"]);
    unsub();

    // Unhandled cross-mount failure stores a one-shot pending failure and clears on take or auth switch
    const handledWhenUnmounted = notifyDiagramsMutationSettled("tok_a", "prj_a", {
      kind: "save_failed",
      originMountId: 1,
      diagramId: "dgm_1",
      chainId: chain,
      opId: op,
      isConflict: true,
      message: "version conflict",
      current: newerRec,
    });
    expect(handledWhenUnmounted).toBe(false);
    setPendingFailedDiagramSave("tok_a", "prj_a", "dgm_1", {
      opId: op,
      chainId: chain,
      baseVersion: 1,
      draft: { title: "Diag", format: "mermaid", description: "", source: "graph TD\nSAVE-->THIS" },
      isConflict: true,
      message: "version conflict",
      current: newerRec,
    });
    const taken = takePendingFailedDiagramSave("tok_a", "prj_a", "dgm_1");
    expect(taken?.draft.source).toBe("graph TD\nSAVE-->THIS");
    expect(taken?.current?.version).toBe(3);
    expect(takePendingFailedDiagramSave("tok_a", "prj_a", "dgm_1")).toBeUndefined();

    resetDiagramsWebState();
  });
});
