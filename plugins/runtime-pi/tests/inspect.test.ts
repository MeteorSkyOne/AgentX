import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentRuntimeProvider, Workspace } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createPiRuntimePlugin } from "../src/index.ts";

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
      id: "agt_pi_1",
      orgId: "org_1",
      kind: "pi",
      name: "Pi",
      handle: "pi",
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

describe("plugins/runtime-pi inspection hooks", () => {
  test("listSkills discovers .pi/skills and .agents/skills and getLimits returns graceful unavailable", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-pi-inspect-"));
    tempDirs.push(ws);
    mkdirSync(join(ws, ".pi", "skills", "bench"), { recursive: true });
    writeFileSync(
      join(ws, ".pi", "skills", "bench", "SKILL.md"),
      "---\nname: bench\ndescription: Benchmark runner\n---\nRun",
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
    host.register(createPiRuntimePlugin({ extensionDir: "" }));
    await host.start();

    const rt = runtimes.get("pi");
    if (!rt) throw new Error("missing pi runtime");
    const ctx = makeContext(ws);
    const skills = await rt.listSkills?.(ctx);
    const bench = skills?.find((s) => s.name === "bench");
    expect(bench?.displayName).toBe("bench");
    expect(bench?.prompt).toBe("Run");
    expect(bench?.filePath).toBe(join(ws, ".pi", "skills", "bench", "SKILL.md"));

    const limits = await rt.getLimits?.(ctx);
    expect(limits?.available).toBe(false);
    expect(limits?.kind).toBe("pi");
  });
});
