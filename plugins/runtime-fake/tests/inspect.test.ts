import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentRuntimeProvider, Workspace } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createFakeRuntimePlugin } from "../src/index.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeContext(workspacePath: string): { agent: Agent; workspace: Workspace } {
  const now = Date.now();
  return {
    agent: {
      id: "agt_fake_1",
      orgId: "org_1",
      kind: "fake",
      name: "Fake",
      handle: "fake",
      description: "",
      systemPrompt: "",
      systemPromptMode: "append",
      model: "",
      effort: "",
      configWorkspaceId: "wks_1",
      defaultWorkspaceId: "wks_1",
      flags: { enabled: true, fastMode: false, yoloMode: false },
      env: {},
      mcpConfig: { disabledTools: [], disabledPlugins: [] },
      runtimeConfig: {},
      createdAt: now,
      updatedAt: now,
    },
    workspace: {
      id: "wks_1",
      orgId: "org_1",
      type: "local",
      name: "WS",
      path: workspacePath,
      config: {},
      createdBy: "usr_1",
      createdAt: now,
      updatedAt: now,
    },
  };
}

describe("plugins/runtime-fake inspection hooks", () => {
  test("provides getLimits and listSkills cleanly", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-fake-inspect-"));
    tempDirs.push(ws);
    mkdirSync(join(ws, ".agents", "skills", "demo"), { recursive: true });
    writeFileSync(
      join(ws, ".agents", "skills", "demo", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Fake workspace skill\n---\nBody",
    );

    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register: (p) => {
        runtimes.set(p.kind, p);
        return () => {
          runtimes.delete(p.kind);
        };
      },
      get: (k) => runtimes.get(k),
      list: () => [],
    });
    host.register(createFakeRuntimePlugin());
    await host.start();

    const rt = runtimes.get("fake");
    if (!rt) throw new Error("missing fake runtime");
    const ctx = makeContext(ws);
    const limits = await rt.getLimits?.(ctx);
    expect(limits?.agentId).toBe("agt_fake_1");
    expect(limits?.kind).toBe("fake");
    expect(limits?.available).toBe(false);

    const skills = await rt.listSkills?.(ctx);
    const demo = skills?.find((s) => s.name === "demo-skill");
    expect(demo?.displayName).toBe("demo-skill");
    expect(demo?.description).toBe("Fake workspace skill");
    expect(demo?.prompt).toBe("Body");
    expect(demo?.filePath).toBe(join(ws, ".agents", "skills", "demo", "SKILL.md"));

    const session = await rt.startSession({
      agentId: ctx.agent.id,
      workspacePath: ws,
      model: "",
      effort: "",
      systemPrompt: "",
      systemPromptMode: "append",
      permissionMode: "acceptEdits",
      fastMode: false,
      yoloMode: false,
      env: {},
      sessionKey: "fake:no-interrupt",
      runtimeConfig: {},
    });
    expect(session.interrupt).toBeUndefined();
    await session.close();
  });
});
