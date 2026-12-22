import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntimeProvider, StartSessionRequest } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createAgyRuntimePlugin, encodeAgyProviderSessionId } from "../src/index.ts";

describe("plugins/runtime-agy cold getContextUsage probe", () => {
  test("resumes session on cold process and waits for usage_update notification", async () => {
    const mockScript = join(tmpdir(), `mock-agy-ctx-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    } else if (msg.method === "session/resume") {
      const sid = msg.params?.sessionId;
      if (sid === "missing-sid") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32004, message: "session missing-sid not found" } }));
      } else {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }));
        setTimeout(() => {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "usage_update", used: 42000, size: 1000000 }
            }
          }));
        }, 20);
      }
    } else if (msg.method === "session/load") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }));
    } else if (msg.method === "session/close") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    }
  }
}
`,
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
    host.register(
      createAgyRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
      }),
    );

    const baseReq: StartSessionRequest = {
      agentId: "agt_agy",
      workspacePath: tmpdir(),
      model: "",
      effort: "",
      systemPrompt: "",
      systemPromptMode: "append",
      permissionMode: "acceptEdits",
      fastMode: false,
      yoloMode: false,
      env: {},
      sessionKey: "channel:chn_agy_ctx:agt_agy",
      runtimeConfig: {},
    };

    try {
      await host.start();
      const rt = runtimes.get("agy");
      if (!rt) throw new Error("missing agy runtime");

      // Cold probe with valid previousSessionId resumes & returns usage_update
      const s1 = await rt.startSession({
        ...baseReq,
        previousSessionId: encodeAgyProviderSessionId("agy_real_99", tmpdir()),
      });
      const usage = await s1.getContextUsage?.(AbortSignal.timeout(2_000));
      expect(usage?.totalTokens).toBe(42_000);
      expect(usage?.contextWindowTokens).toBe(1_000_000);
      await s1.close();

      // Switching the ACP session for a usage probe must never expose a steering target.
      const switched = await rt.startSession({
        ...baseReq,
        previousSessionId: encodeAgyProviderSessionId("agy_real_100", tmpdir()),
      });
      const probing = switched.getContextUsage?.(AbortSignal.timeout(2_000));
      expect(switched.canSteer?.()).toBe(false);
      await expect(switched.steer?.({ prompt: "not a turn", attachments: [] })).rejects.toThrow(
        "No active Antigravity prompt",
      );
      expect((await probing)?.totalTokens).toBe(42_000);
      expect(switched.canSteer?.()).toBe(false);
      await switched.close();

      // Cold probe with stale/missing sessionId returns null cleanly
      const s2 = await rt.startSession({
        ...baseReq,
        sessionKey: "channel:chn_agy_missing:agt_agy",
        previousSessionId: encodeAgyProviderSessionId("missing-sid", tmpdir()),
      });
      expect(await s2.getContextUsage?.(AbortSignal.timeout(2_000))).toBeNull();
      await s2.close();
    } finally {
      await host.close();
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });
});
