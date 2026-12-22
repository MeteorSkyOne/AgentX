import { describe, expect, test } from "bun:test";
import type { AgentRuntimeProvider, RuntimeEvent } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createFakeRuntimePlugin } from "../src/index.ts";

describe("plugins/runtime-fake (TDD)", () => {
  test("registers fake runtime, streams deltas & plan, handles input_request, and cleans up on stop", async () => {
    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register(provider) {
        runtimes.set(provider.kind, provider);
        return () => {
          runtimes.delete(provider.kind);
        };
      },
      get: (kind) => runtimes.get(kind),
      list: () =>
        Array.from(runtimes.values()).map((r) => ({ kind: r.kind, displayName: r.displayName })),
    });

    host.register(createFakeRuntimePlugin({ chunkDelayMs: 5 }));
    const res = await host.start();
    expect(res.failed).toEqual([]);

    const rt = runtimes.get("fake");
    expect(rt).toBeDefined();
    if (!rt) throw new Error("missing fake runtime");

    // 1. Streaming echo turn
    const s1 = await rt.startSession({
      agentId: "agt_1",
      workspacePath: "/tmp",
      model: "fake-1",
      effort: "",
      systemPrompt: "",
      systemPromptMode: "append",
      permissionMode: "acceptEdits",
      fastMode: false,
      yoloMode: false,
      env: {},
      sessionKey: "k1",
      runtimeConfig: {},
    });
    expect(s1.currentSessionId()).toBe("fake:k1");
    expect(s1.isAlive()).toBe(true);
    const prompt = "hello world\n\n第二段\r\n😀 last line";
    const send1 = s1.send({ prompt, attachments: [] });
    const events1: RuntimeEvent[] = [];
    for await (const ev of s1.events()) events1.push(ev);
    await send1;
    expect(events1.some((e) => e.type === "delta" && e.plan?.steps.length)).toBe(true);
    expect(events1.at(-1)?.type).toBe("completed");
    const streamed = events1.map((e) => (e.type === "delta" ? e.text : "")).join("");
    expect(streamed).toBe(`Fake reply: ${prompt}`);
    expect(events1.at(-1)).toMatchObject({ type: "completed", text: streamed });
    await s1.close();
    expect(s1.isAlive()).toBe(false);

    // 2. Interactive input_request turn
    const s2 = await rt.startSession({
      agentId: "agt_1",
      workspacePath: "/tmp",
      model: "fake-1",
      effort: "",
      systemPrompt: "",
      systemPromptMode: "append",
      permissionMode: "acceptEdits",
      fastMode: false,
      yoloMode: false,
      env: {},
      sessionKey: "k2",
      runtimeConfig: {},
    });
    const send2 = s2.send({ prompt: "[ask] Continue?", attachments: [] });
    const events2: RuntimeEvent[] = [];
    for await (const ev of s2.events()) {
      events2.push(ev);
      if (ev.type === "input_request") {
        await s2.respondToInputRequest(ev.request.questionId, "proceed");
      }
    }
    await send2;
    const completed = events2.find((e) => e.type === "completed");
    expect(completed?.type === "completed" && completed.text).toContain("proceed");
    await s2.close();

    // 3. Stop plugin unregisters runtime cleanly via LIFO effect
    await host.engine.stopPlugin("@agentx/plugin-runtime-fake");
    expect(runtimes.has("fake")).toBe(false);
    await host.close();
  });

  test("aborting during interactive input_request emits canceled cleanly without hanging or rejecting", async () => {
    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register(provider) {
        runtimes.set(provider.kind, provider);
        return () => {
          runtimes.delete(provider.kind);
        };
      },
      get: (kind) => runtimes.get(kind),
      list: () => [],
    });

    host.register(createFakeRuntimePlugin({ chunkDelayMs: 5 }));
    await host.start();
    const rt = runtimes.get("fake");
    if (!rt) throw new Error("missing fake runtime");

    const session = await rt.startSession({
      agentId: "agt_1",
      workspacePath: "/tmp",
      model: "fake-1",
      effort: "",
      systemPrompt: "",
      systemPromptMode: "append",
      permissionMode: "acceptEdits",
      fastMode: false,
      yoloMode: false,
      env: {},
      sessionKey: "cancel-ask",
      runtimeConfig: {},
    });

    const ac = new AbortController();
    const events: RuntimeEvent[] = [];
    const sendPromise = session.send({ prompt: "[ask] proceed?", attachments: [] }, ac.signal);
    const consumePromise = (async () => {
      for await (const ev of session.events()) {
        events.push(ev);
        if (ev.type === "input_request") {
          ac.abort();
        }
      }
    })();

    const race = await Promise.race([
      Promise.all([sendPromise, consumePromise]).then(() => "done"),
      Bun.sleep(500).then(() => "timeout"),
    ]);
    expect(race).toBe("done");
    const terminals = events.filter(
      (e) => e.type === "completed" || e.type === "failed" || e.type === "canceled",
    );
    expect(terminals).toEqual([{ type: "canceled" }]);
    await session.close();
    await host.close();
  });
});
