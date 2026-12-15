import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentRuntimeProvider, Workspace } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createAgyRuntimePlugin } from "../src/index.ts";
import { inspectAgyLimits } from "../src/inspect.ts";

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
      id: "agt_agy_1",
      orgId: "org_1",
      kind: "agy",
      name: "Agy",
      handle: "agy",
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

describe("plugins/runtime-agy inspection hooks", () => {
  test("listSkills scans .agents/skills and .agent/skills and getLimits parses mock agy usage", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-agy-inspect-"));
    tempDirs.push(ws);
    mkdirSync(join(ws, ".agents", "skills", "deploy"), { recursive: true });
    writeFileSync(
      join(ws, ".agents", "skills", "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: Deploy app\n---\nRun deploy",
    );

    const mockBin = join(ws, "mock-agy");
    writeFileSync(
      mockBin,
      `#!/bin/sh\necho '{"auth":{"loggedIn":true,"plan":"pro"},"windows":[{"label":"Daily","usedPercent":15,"remainingPercent":85}]}'\n`,
    );
    chmodSync(mockBin, 0o755);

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
    host.register(createAgyRuntimePlugin({ command: mockBin }));
    await host.start();

    const rt = runtimes.get("agy");
    if (!rt) throw new Error("missing agy runtime");
    const ctx = makeContext(ws);
    const skills = await rt.listSkills?.(ctx);
    const deploy = skills?.find((s) => s.name === "deploy");
    expect(deploy?.displayName).toBe("deploy");
    expect(deploy?.prompt).toBe("Run deploy");
    expect(deploy?.filePath).toBe(join(ws, ".agents", "skills", "deploy", "SKILL.md"));

    const limits = await rt.getLimits?.(ctx);
    expect(limits?.available).toBe(true);
    expect(limits?.plan).toBe("pro");
    expect(limits?.auth).toEqual({ loggedIn: true, plan: "pro" });
    expect(limits?.windows[0]?.usedPercent).toBe(15);
  });

  test("inspectAgyLimits escalates to SIGKILL on SIGTERM-trapping child without hanging", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-agy-sigterm-"));
    tempDirs.push(ws);
    const mockBin = join(ws, "trap-agy");
    writeFileSync(mockBin, "#!/bin/sh\ntrap '' TERM\nexec sleep 30\n");
    chmodSync(mockBin, 0o755);

    const t0 = Date.now();
    const res = await inspectAgyLimits(mockBin, makeContext(ws).agent, AbortSignal.timeout(80));
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1_000);
    expect(res.available).toBe(false);
    expect(res.error).toContain("timed out");
  });
});
