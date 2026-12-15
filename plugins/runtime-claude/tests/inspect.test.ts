import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentRuntimeProvider, Workspace } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createClaudeRuntimePlugin } from "../src/index.ts";
import { inspectClaudeLimits } from "../src/inspect.ts";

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
      id: "agt_claude_1",
      orgId: "org_1",
      kind: "claude",
      name: "Claude",
      handle: "claude",
      description: "",
      systemPrompt: "",
      systemPromptMode: "append",
      model: "",
      effort: "",
      configWorkspaceId: "wks_1",
      defaultWorkspaceId: "wks_1",
      flags: { enabled: true, fastMode: false, yoloMode: false },
      env: { CLAUDE_CONFIG_DIR: join(workspacePath, ".claude-empty") },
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

describe("plugins/runtime-claude inspection hooks", () => {
  test("listSkills scans .claude/skills & .agents/skills and getLimits parses mock claude auth status + handles missing binary", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-claude-inspect-"));
    tempDirs.push(ws);

    mkdirSync(join(ws, ".claude", "skills", "reviewer"), { recursive: true });
    writeFileSync(
      join(ws, ".claude", "skills", "reviewer", "SKILL.md"),
      "---\nname: Code Review\ndescription: Review diffs\n---\nDo review",
    );
    mkdirSync(join(ws, ".claude", "skills", "hidden"), { recursive: true });
    writeFileSync(
      join(ws, ".claude", "skills", "hidden", "SKILL.md"),
      "---\nname: hidden\nuser-invocable: false\n---\nHidden",
    );

    const mockBin = join(ws, "mock-claude");
    writeFileSync(
      mockBin,
      `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"oauth","apiProvider":"anthropic","subscriptionType":"max","rateLimits":{"five_hour":{"used_percentage":25,"resets_at":1893456000}}}'\n`,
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
    host.register(createClaudeRuntimePlugin({ command: mockBin }));
    await host.start();

    const rt = runtimes.get("claude");
    expect(rt).toBeDefined();
    if (!rt) throw new Error("missing claude runtime");
    const ctx = makeContext(ws);

    const skills = await rt.listSkills?.(ctx);
    expect(skills?.map((s) => s.name)).toEqual(["code-review"]);
    expect(skills?.[0]?.displayName).toBe("Code Review");
    expect(skills?.[0]?.description).toBe("Review diffs");
    expect(skills?.[0]?.prompt).toBe("Do review");
    expect(skills?.[0]?.filePath).toBe(join(ws, ".claude", "skills", "reviewer", "SKILL.md"));

    const limits = await rt.getLimits?.(ctx);
    expect(limits?.available).toBe(true);
    expect(limits?.plan).toBe("max");
    expect(limits?.auth).toEqual({
      loggedIn: true,
      method: "oauth",
      provider: "anthropic",
      plan: "max",
    });
    expect(limits?.windows[0]?.usedPercent).toBe(25);
    expect(limits?.windows[0]?.remainingPercent).toBe(75);
  });

  test("getLimits falls back cleanly when CLI binary is missing", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-claude-missing-"));
    tempDirs.push(ws);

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
    host.register(createClaudeRuntimePlugin({ command: join(ws, "nonexistent-claude") }));
    await host.start();

    const rt = runtimes.get("claude");
    expect(rt).toBeDefined();
    const limits = await rt?.getLimits?.(makeContext(ws));
    expect(limits?.available).toBe(false);
    expect(limits?.error).toBeTruthy();
  });

  test("inspectClaudeLimits escalates to SIGKILL on SIGTERM-trapping child without hanging", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-claude-sigterm-"));
    tempDirs.push(ws);
    const mockBin = join(ws, "trap-claude");
    writeFileSync(mockBin, "#!/bin/sh\ntrap '' TERM\nexec sleep 30\n");
    chmodSync(mockBin, 0o755);

    const t0 = Date.now();
    const res = await inspectClaudeLimits(mockBin, makeContext(ws).agent, AbortSignal.timeout(80));
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1_000);
    expect(res.available).toBe(false);
    expect(res.error).toContain("timed out");
  });
});
