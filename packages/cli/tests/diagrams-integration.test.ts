import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createDiagramsPlugin } from "@agentx/plugin-diagrams";
import { DIAGRAMS_PLUGIN_ID } from "@agentx/plugin-diagrams/schema";
import {
  createDiagramsClient,
  DiagramsApiError,
  registerDiagramsWebPlugin,
} from "@agentx/plugin-diagrams/web";
import { IdPrefix, newId, type PluginDefinition } from "@agentx/plugin-sdk";
import { useSlotStore } from "@agentx/web-core";

async function addOrgUser(
  kernel: ReturnType<typeof createKernel>,
  params: { username: string; password: string; orgId: string; role: "owner" | "admin" | "member" },
): Promise<{ userId: string; token: string }> {
  const now = Date.now();
  const userId = newId(IdPrefix.user);
  const passwordHash = await Bun.password.hash(params.password, { algorithm: "bcrypt", cost: 4 });
  kernel.db.sqlite
    .query(
      "INSERT INTO users (id, username, display_name, password_hash, password_updated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(userId, params.username, params.username, passwordHash, now, now, now);
  kernel.db.sqlite
    .query("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
    .run(params.orgId, userId, params.role, now);
  const login = await kernel.auth.login(params.username, params.password);
  return { userId, token: login.token };
}

describe("@agentx/plugin-diagrams full Kernel + SQLite + HTTP + UI Slot integration (M3 Batch 5)", () => {
  test("persists diagrams across plugin reload & kernel restart, enforces org isolation, sanitizes D2 CLI & Mermaid output, and mounts UI slots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-diagrams-int-"));
    const dbPath = join(dir, "agentx.db");
    const fakeD2 = join(dir, "fake-d2.sh");
    writeFileSync(
      fakeD2,
      `#!/bin/sh
cat >/dev/null
printf '<svg width="160" height="80" onload="alert(1)"><script>bad()</script><text x="10" y="40">D2_INT_OK</text></svg>'
`,
      "utf8",
    );
    chmodSync(fakeD2, 0o755);

    let kernel1: ReturnType<typeof createKernel> | null = createKernel({
      dbPath,
      setupToken: "setup-dgm",
    });
    kernel1.engine.register(
      createDiagramsPlugin({ d2Command: fakeD2 }) as PluginDefinition<unknown>,
    );

    let server1: ReturnType<ReturnType<typeof createKernel>["listen"]> | null = null;
    let kernel2: ReturnType<typeof createKernel> | null = null;
    let server2: ReturnType<ReturnType<typeof createKernel>["listen"]> | null = null;

    try {
      const startRes = await kernel1.start();
      expect(startRes.failed).toHaveLength(0);
      server1 = kernel1.listen(0);
      const baseUrl1 = `http://127.0.0.1:${server1.port}`;

      const alice = await kernel1.auth.setupAdmin({
        setupToken: "setup-dgm",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org A",
      });
      const orgBId = newId(IdPrefix.org);
      const now = Date.now();
      kernel1.db.sqlite
        .query("INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(orgBId, "Org B", now, now);
      const bob = await addOrgUser(kernel1, {
        username: "bob",
        password: "password123",
        orgId: orgBId,
        role: "owner",
      });

      const wsA = kernel1.chat.createWorkspace({
        orgId: alice.org.id,
        type: "local",
        name: "WS A",
        path: dir,
        createdBy: alice.user.id,
      });
      const projA = kernel1.chat.createProject({
        orgId: alice.org.id,
        name: "Alpha",
        workspaceId: wsA.id,
        createdBy: alice.user.id,
      });

      const aliceClient = createDiagramsClient(
        () => alice.token,
        `${baseUrl1}/api/plugins/diagrams`,
      );
      const bobClient = createDiagramsClient(() => bob.token, `${baseUrl1}/api/plugins/diagrams`);

      // 1. Create & update Mermaid diagram via typed Hono RPC
      const created = await aliceClient.createDiagram(projA.id, {
        title: "Service Map",
        format: "mermaid",
        description: "Initial map",
        source: 'flowchart LR\n  API["<script>x()</script>API"] --> DB[SQLite]',
      });
      expect(created.version).toBe(1);

      const updated = await aliceClient.updateDiagram(created.id, {
        source: "flowchart TD\n  API --> Cache --> DB",
        expectedVersion: 1,
      });
      expect(updated.version).toBe(2);

      // Stale version conflict returns 409
      let conflictErr: unknown;
      try {
        await aliceClient.updateDiagram(created.id, {
          source: "flowchart TD\n  Old --> Write",
          expectedVersion: 1,
        });
      } catch (err) {
        conflictErr = err;
      }
      expect(conflictErr).toBeInstanceOf(DiagramsApiError);
      expect((conflictErr as DiagramsApiError).status).toBe(409);

      // 2. Cross-org isolation over real HTTP
      let bobListErr: unknown;
      try {
        await bobClient.listDiagrams(projA.id);
      } catch (err) {
        bobListErr = err;
      }
      expect(bobListErr).toBeInstanceOf(DiagramsApiError);
      expect((bobListErr as DiagramsApiError).status).toBe(404);

      // 3. Render both Mermaid and D2 CLI with mandatory sanitization
      const mermaidSvg = await aliceClient.renderDiagram({
        format: "mermaid",
        source: created.source,
        projectId: projA.id,
      });
      expect(mermaidSvg.svg).toContain("<svg");
      expect(mermaidSvg.svg.toLowerCase()).not.toContain("<script>");

      const d2Svg = await aliceClient.renderDiagram({
        format: "d2",
        source: "a -> b",
        projectId: projA.id,
      });
      expect(d2Svg.svg).toContain("D2_INT_OK");
      expect(d2Svg.svg.toLowerCase()).not.toContain("<script");
      expect(d2Svg.svg.toLowerCase()).not.toContain("onload");

      // 4. Hot reload plugin -> persisted diagrams still accessible
      await kernel1.engine.reloadPlugin(DIAGRAMS_PLUGIN_ID);
      const afterReload = await aliceClient.getDiagram(created.id);
      expect(afterReload.version).toBe(2);
      expect(afterReload.source).toBe("flowchart TD\n  API --> Cache --> DB");

      // 5. Full kernel restart -> SQLite p_diagrams_items persisted
      server1.stop(true);
      server1 = null;
      await kernel1.shutdown();
      kernel1 = null;

      kernel2 = createKernel({ dbPath, setupToken: "setup-dgm" });
      kernel2.engine.register(
        createDiagramsPlugin({ d2Command: fakeD2 }) as PluginDefinition<unknown>,
      );
      expect((await kernel2.start()).failed).toHaveLength(0);
      server2 = kernel2.listen(0);
      const baseUrl2 = `http://127.0.0.1:${server2.port}`;

      const alice2 = await kernel2.auth.login("alice", "password123");
      const aliceClient2 = createDiagramsClient(
        () => alice2.token,
        `${baseUrl2}/api/plugins/diagrams`,
      );
      const afterRestart = await aliceClient2.listDiagrams(projA.id);
      expect(afterRestart.totalCount).toBe(1);
      expect(afterRestart.diagrams[0]?.id).toBe(created.id);
      expect(afterRestart.diagrams[0]?.version).toBe(2);

      // 6. UI Slot registration (nav.projectViews + markdown.codeBlocks) & LIFO cleanup
      useSlotStore.getState().clear();
      const disposeWeb = registerDiagramsWebPlugin({
        registerSlot: (slotId, entry) => useSlotStore.getState().register(slotId, entry),
      });
      expect(
        useSlotStore
          .getState()
          .getSlot("nav.projectViews")
          .map((s) => s.id),
      ).toContain("diagrams");
      expect(
        useSlotStore
          .getState()
          .getSlot("markdown.codeBlocks")
          .map((s) => s.id),
      ).toEqual(["mermaid", "mmd", "d2"]);
      await disposeWeb();
      expect(useSlotStore.getState().getSlot("nav.projectViews")).toHaveLength(0);
      expect(useSlotStore.getState().getSlot("markdown.codeBlocks")).toHaveLength(0);
    } finally {
      server1?.stop(true);
      if (kernel1) await kernel1.shutdown();
      server2?.stop(true);
      if (kernel2) await kernel2.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
