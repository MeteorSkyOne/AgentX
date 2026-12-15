import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentRuntimeProvider, Workspace } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createCodexRuntimePlugin } from "../src/index.ts";
import { inspectCodexLimits } from "../src/inspect.ts";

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
      id: "agt_codex_1",
      orgId: "org_1",
      kind: "codex",
      name: "Codex",
      handle: "codex",
      description: "",
      systemPrompt: "",
      systemPromptMode: "append",
      model: "",
      effort: "",
      configWorkspaceId: "wks_1",
      defaultWorkspaceId: "wks_1",
      flags: { enabled: true, fastMode: false, yoloMode: false },
      env: { CODEX_HOME: join(workspacePath, ".codex-empty") },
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

describe("plugins/runtime-codex inspection hooks", () => {
  test("listSkills scans .codex/skills & .agents/skills and getLimits reads JSON-RPC rateLimits", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-codex-inspect-"));
    tempDirs.push(ws);

    mkdirSync(join(ws, ".codex", "skills", "refactor"), { recursive: true });
    writeFileSync(
      join(ws, ".codex", "skills", "refactor", "SKILL.md"),
      "---\nname: refactor\ndescription: Clean refactor\n---\nRefactor",
    );

    const mockBin = join(ws, "mock-codex");
    writeFileSync(
      mockBin,
      `#!/usr/bin/env bun
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    if (msg.method === "account/read") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { account: { planType: "plus" } } }));
    if (msg.method === "account/rateLimits/read") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1893456000 } } } }));
  }
}
`,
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
    host.register(createCodexRuntimePlugin({ command: mockBin }));
    await host.start();

    const rt = runtimes.get("codex");
    if (!rt) throw new Error("missing codex runtime");
    const ctx = makeContext(ws);
    const skills = await rt.listSkills?.(ctx);
    const refactor = skills?.find((s) => s.name === "refactor");
    expect(refactor?.displayName).toBe("refactor");
    expect(refactor?.prompt).toBe("Refactor");
    expect(refactor?.filePath).toBe(join(ws, ".codex", "skills", "refactor", "SKILL.md"));

    const limits = await rt.getLimits?.(ctx);
    expect(limits?.available).toBe(true);
    expect(limits?.plan).toBe("plus");
    expect(limits?.auth?.loggedIn).toBe(true);
    expect(limits?.auth?.provider).toBe("openai");
    expect(limits?.auth?.plan).toBe("plus");
    expect(limits?.windows[0]?.usedPercent).toBe(40);
  });

  test("inspectCodexLimits resolves immediately when responses arrive and SIGKILLs SIGTERM-trapping child on timeout", async () => {
    const ws = mkdtempSync(join(tmpdir(), "agentx-codex-sigterm-"));
    tempDirs.push(ws);

    const hangAfterReply = join(ws, "codex-stay-open");
    writeFileSync(
      hangAfterReply,
      `#!/usr/bin/env bun
console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { account: { planType: "pro" } } }));
console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 60 } } } }));
setInterval(() => {}, 1000);
`,
    );
    chmodSync(hangAfterReply, 0o755);

    const t0 = Date.now();
    const fast = await inspectCodexLimits(hangAfterReply, makeContext(ws).agent);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(fast.available).toBe(true);
    expect(fast.plan).toBe("pro");

    const trapBin = join(ws, "trap-codex");
    writeFileSync(trapBin, "#!/bin/sh\ntrap '' TERM\nexec sleep 30\n");
    chmodSync(trapBin, 0o755);

    const t1 = Date.now();
    const timedOut = await inspectCodexLimits(
      trapBin,
      makeContext(ws).agent,
      AbortSignal.timeout(80),
    );
    expect(Date.now() - t1).toBeLessThan(1_000);
    expect(timedOut.available).toBe(false);
    expect(timedOut.error).toContain("timed out");
  });
});
