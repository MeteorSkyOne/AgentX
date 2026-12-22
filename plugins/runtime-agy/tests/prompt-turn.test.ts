import { describe, expect, test } from "bun:test";
import { RuntimeSteerUncertainError } from "@agentx/plugin-sdk";
import { type AgyRecord, AgyRpcError } from "../src/model.ts";
import { AgyPromptTurn } from "../src/prompt-turn.ts";

const input = { prompt: "first", attachments: [] };
const change = { prompt: "change", context: "context", attachments: [] };
const end = { stopReason: "end_turn" };

function start(timeoutMs = 10000) {
  const requests: Array<ReturnType<typeof Promise.withResolvers<AgyRecord>>> = [];
  const controller = new AbortController();
  let recycled = 0;
  const rpc = {
    isClosed: false,
    callMap(method: string, params?: AgyRecord) {
      expect(method).toBe("session/prompt");
      expect(params?.sessionId).toBe("raw-session");
      expect(params?.prompt).toEqual([
        {
          type: "text",
          text: requests.length ? "context\n\nCurrent user message:\nchange" : "first",
        },
      ]);
      const req = Promise.withResolvers<AgyRecord>();
      requests.push(req);
      return req.promise;
    },
  };
  const turn = new AgyPromptTurn(
    rpc,
    "raw-session",
    input,
    controller.signal,
    async () => {
      recycled++;
    },
    timeoutMs,
  );
  return { turn, requests, controller, recycled: () => recycled, rpc };
}

describe("AGY in-turn steering", () => {
  test("old end_turn transfers ownership, only the last RPC ends the turn", async () => {
    const { turn, requests, recycled } = start();
    const steer = turn.steer(change);
    expect(turn.canSteer()).toBe(false);
    await expect(turn.steer(change)).rejects.toThrow("No available");
    requests[0]?.resolve(end);
    await steer;
    expect(turn.canSteer()).toBe(true);
    const again = turn.steer(change);
    requests[1]?.resolve(end);
    const last = { ...end, usage: { totalTokens: 45 } };
    requests[2]?.resolve(last);
    await again;
    expect(await turn.result).toBe(last);
    expect(turn.canSteer()).toBe(false);
    await expect(turn.steer(change)).rejects.toThrow("No available");
    expect(requests).toHaveLength(3);
    expect(recycled()).toBe(0);
  });

  test("explicit rejection leaves the original prompt active and retryable", async () => {
    const { turn, requests, recycled } = start();
    const steer = turn.steer(change);
    requests[1]?.reject(new AgyRpcError("session/prompt", -32602, "rejected"));
    await expect(steer).rejects.toThrow("rejected");
    expect(turn.canSteer()).toBe(true);
    const retry = turn.steer(change);
    requests[2]?.resolve(end);
    await retry;
    requests[0]?.resolve({ ...end, text: "original" });
    expect(await turn.result).toMatchObject({ text: "original" });
    expect(recycled()).toBe(0);
  });

  test("pre-dispatch failures never write, cancel or recycle", async () => {
    const { turn, requests, recycled, rpc } = start();
    await expect(turn.steer(change, AbortSignal.abort(new Error("stopped")))).rejects.toThrow(
      "stopped",
    );
    await expect(
      turn.steer({
        ...change,
        attachments: [
          {
            id: "a",
            kind: "file",
            contentType: "text/plain",
            sizeBytes: 1,
            filename: "a",
            localPath: "a",
          },
        ],
      }),
    ).rejects.toThrow("attachments");
    rpc.isClosed = true;
    expect(turn.canSteer()).toBe(false);
    expect(requests).toHaveLength(1);
    requests[0]?.reject(new Error("connection lost"));
    await expect(turn.result).rejects.toThrow("connection lost");
    expect(recycled()).toBe(0);
  });

  for (const scenario of ["abort", "interrupt", "disconnect", "timeout", "cancelled"]) {
    test(`unconfirmed handoff: ${scenario} recycles once and ignores late results`, async () => {
      const { turn, requests, controller, recycled } = start(scenario === "timeout" ? 15 : 10000);
      const ac = new AbortController();
      const steer = turn.steer(change, ac.signal);
      if (scenario === "abort") ac.abort();
      if (scenario === "interrupt") controller.abort();
      if (scenario === "disconnect") requests[1]?.reject(new Error("pipe closed"));
      if (scenario === "cancelled") requests[0]?.resolve({ stopReason: "cancelled" });
      await expect(steer).rejects.toBeInstanceOf(RuntimeSteerUncertainError);
      requests[0]?.resolve(end);
      requests[1]?.resolve(end);
      expect(await turn.result).toEqual({ stopReason: "cancelled" });
      expect(recycled()).toBe(1);
      expect(turn.canSteer()).toBe(false);
    });
  }
});
