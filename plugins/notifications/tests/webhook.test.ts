import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  NotificationValidationError,
  renderWebhookURL,
  serializeCompactWebhookPayload,
  signWebhookPayload,
  truncateCodePoints,
  validateWebhookURL,
  WEBHOOK_PAYLOAD_BYTE_LIMIT,
  WebhookDeliveryError,
  type WebhookNotificationPayload,
  WebhookNotifierProvider,
} from "../src/server/webhook.ts";

function makePayload(
  overrides: Partial<WebhookNotificationPayload> = {},
): WebhookNotificationPayload {
  return {
    event: "agent.message.created",
    delivery: "dlv_test_1",
    title: "Fake Agent",
    organizationId: "org_1",
    conversationType: "channel",
    conversationId: "chn_1",
    message: {
      id: "msg_1",
      orgId: "org_1",
      conversationType: "channel",
      conversationId: "chn_1",
      senderType: "agent",
      senderId: "agt_1",
      kind: "text",
      body: "Hello from agent",
      replyToId: null,
      createdAt: 1_700_000_000_000,
    },
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("@agentx/plugin-notifications webhook provider (TDD)", () => {
  test("validates webhook URLs strictly and rejects credentials, non-http schemes, and host placeholders", () => {
    expect(validateWebhookURL("", false)).toBe("");
    expect(() => validateWebhookURL("", true)).toThrow(NotificationValidationError);
    expect(validateWebhookURL("https://hooks.example.com/notify", true)).toBe(
      "https://hooks.example.com/notify",
    );
    const titleToken = "$\u007btitle}";
    const bodyToken = "$\u007bbody}";
    expect(validateWebhookURL(`https://api.day.app/key/${titleToken}/${bodyToken}`, true)).toBe(
      `https://api.day.app/key/${titleToken}/${bodyToken}`,
    );
    expect(validateWebhookURL("https://api.day.app/key/$%7Btitle%7D/%24%7bbody%7d", true)).toBe(
      "https://api.day.app/key/$%7Btitle%7D/%24%7bbody%7d",
    );

    expect(() => validateWebhookURL("ftp://example.com/hook", true)).toThrow(
      NotificationValidationError,
    );
    expect(() => validateWebhookURL("javascript:alert(1)", true)).toThrow(
      NotificationValidationError,
    );
    expect(() => validateWebhookURL("https://user:pass@example.com/hook", true)).toThrow(
      NotificationValidationError,
    );
    expect(() => validateWebhookURL("https://example.com/hook with space", true)).toThrow(
      NotificationValidationError,
    );
    expect(() => validateWebhookURL(`https://${titleToken}.example.com/hook`, true)).toThrow(
      NotificationValidationError,
    );
  });

  test("renders URL placeholders in a single pass with %20 spaces and Unicode-safe truncation", () => {
    const titleToken = "$\u007btitle}";
    const bodyToken = "$\u007bbody}";
    const rendered = renderWebhookURL(
      `https://api.day.app/key/${titleToken}/${bodyToken}`,
      makePayload({
        title: `Agent ${bodyToken}`,
        message: {
          id: "msg_1",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "chn_1",
          senderType: "agent",
          senderId: "agt_1",
          kind: "text",
          body: "hello   world\nsecond line",
          replyToId: null,
          createdAt: 1_700_000_000_000,
        },
      }),
    );
    expect(rendered).toBe(
      "https://api.day.app/key/Agent%20%24%7Bbody%7D/hello%20world%20second%20line",
    );

    const inputRendered = renderWebhookURL(
      "https://api.day.app/key/%24%7Btitle%7D/$%7bbody%7d",
      makePayload({
        event: "agent.input.request",
        title: "Coder needs input",
        message: undefined,
        inputRequest: {
          runId: "run_1",
          agentId: "agt_1",
          questionId: "irq_1",
          question: "Allow running tests?",
          options: [],
        },
      }),
    );
    expect(inputRendered).toBe(
      "https://api.day.app/key/Coder%20needs%20input/Allow%20running%20tests%3F",
    );

    // Surrogate-pair emoji truncation must not produce broken UTF-16 code units
    const emojis = "🚀".repeat(60);
    const truncated = truncateCodePoints(emojis, 10);
    expect(Array.from(truncated).length).toBe(10);
    expect(truncated.endsWith("...")).toBe(true);
    expect(truncated.includes("\uFFFD")).toBe(false);
  });

  test("signs payloads with v1-compatible HMAC-SHA256 format and compacts oversized payloads", () => {
    const body = '{"hello":"world"}';
    const ts = "1700000000";
    const expected = `sha256=${createHmac("sha256", "top-secret")
      .update(`${ts}.${body}`)
      .digest("hex")}`;
    expect(signWebhookPayload("top-secret", ts, body)).toBe(expected);

    const bigJson = serializeCompactWebhookPayload(
      makePayload({
        message: {
          id: "msg_big",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "chn_1",
          senderType: "agent",
          senderId: "agt_1",
          kind: "text",
          body: "A".repeat(500),
          metadata: {
            thinking: "secret reasoning ".repeat(500),
            process: [{ kind: "tool_call", text: "huge" }],
            hugeBlob: "X".repeat(12_000),
          },
          replyToId: null,
          createdAt: 1_700_000_000_000,
        },
      }),
    );
    expect(Buffer.byteLength(bigJson, "utf8")).toBeLessThanOrEqual(WEBHOOK_PAYLOAD_BYTE_LIMIT);
    const parsed = JSON.parse(bigJson) as WebhookNotificationPayload;
    expect(parsed.message?.body.length).toBe(50);
    expect(parsed.message?.metadata).toBeUndefined();
  });

  test("delivers signed HTTP POST, reports non-2xx errors, and enforces timeouts", async () => {
    const received: Array<{ url: string; headers: Headers; body: string }> = [];
    const provider = new WebhookNotifierProvider({
      now: () => 1_700_000_000_000,
      fetchImpl: async (input, init) => {
        received.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: String(init?.body ?? ""),
        });
        return new Response("ok", { status: 204 });
      },
    });

    const titleToken = "$\u007btitle}";
    const bodyToken = "$\u007bbody}";
    const channel = {
      id: "nch_1",
      orgId: "org_1",
      type: "webhook",
      name: "Ops Hook",
      enabled: true,
      events: ["agent.message.created" as const],
      config: { url: `https://hooks.example.com/${titleToken}/${bodyToken}`, secret: "my-secret" },
      createdBy: "usr_1",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };

    const res = await provider.deliver({
      channel,
      payload: makePayload(),
      signal: new AbortController().signal,
      timeoutMs: 2_000,
    });
    expect(res.statusCode).toBe(204);
    expect(received.length).toBe(1);
    const first = received[0];
    if (!first) throw new Error("Expected a webhook delivery");
    expect(first.url).toBe("https://hooks.example.com/Fake%20Agent/Hello%20from%20agent");
    expect(first.headers.get("X-AgentX-Event")).toBe("agent.message.created");
    expect(first.headers.get("X-AgentX-Delivery")).toBe("dlv_test_1");
    expect(first.headers.get("X-AgentX-Timestamp")).toBe("1700000000");
    expect(first.headers.get("X-AgentX-Signature")).toBe(
      signWebhookPayload("my-secret", "1700000000", first.body),
    );

    const failingProvider = new WebhookNotifierProvider({
      fetchImpl: async () => new Response("bad gateway", { status: 502 }),
    });
    try {
      await failingProvider.deliver({
        channel,
        payload: makePayload(),
        signal: new AbortController().signal,
        timeoutMs: 1_000,
      });
      throw new Error("Expected delivery to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(WebhookDeliveryError);
      expect((err as WebhookDeliveryError).statusCode).toBe(502);
    }

    const slowProvider = new WebhookNotifierProvider({
      fetchImpl: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        }),
    });
    const started = Date.now();
    try {
      await slowProvider.deliver({
        channel,
        payload: makePayload(),
        signal: new AbortController().signal,
        timeoutMs: 120,
      });
      throw new Error("Expected timeout");
    } catch (err) {
      expect(err).toBeInstanceOf(WebhookDeliveryError);
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  test("R1 P1 #3 & P2 #1: rejects HTTP 301/302/307/308 redirects without retrying, redacts URLs in error messages, and validates nested config lengths/types", async () => {
    // 1. Validate merged config types & length limits inside WebhookNotifierProvider
    const provider = new WebhookNotifierProvider();
    expect(() =>
      provider.validateConfig({ url: `https://example.com/${"a".repeat(2040)}` }, true),
    ).toThrow(NotificationValidationError);
    expect(() =>
      provider.validateConfig({ url: "https://example.com/ok", secret: "s".repeat(513) }, true),
    ).toThrow(NotificationValidationError);
    expect(() => provider.validateConfig({ url: 12345 }, true)).toThrow(
      NotificationValidationError,
    );
    expect(() =>
      provider.validateConfig({ url: "https://example.com/ok", secret: { bad: true } }, true),
    ).toThrow(NotificationValidationError);

    // 2. Real local HTTP server testing 301, 302, 307, 308 (including self-redirect 307 -> 204)
    for (const redirectCode of [301, 302, 307, 308]) {
      let hits = 0;
      const srv = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          hits += 1;
          if (hits === 1) {
            return new Response(null, {
              status: redirectCode,
              headers: { Location: req.url },
            });
          }
          return new Response(null, { status: 204 });
        },
      });
      try {
        const realProvider = new WebhookNotifierProvider();
        const channel = {
          id: "nch_redir",
          orgId: "org_1",
          type: "webhook",
          name: "Redir Hook",
          enabled: true,
          events: ["agent.message.created" as const],
          config: { url: `http://127.0.0.1:${srv.port}/hook?token=super-secret`, secret: "" },
          createdBy: "usr_1",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        };
        try {
          await realProvider.deliver({
            channel,
            payload: makePayload(),
            signal: new AbortController().signal,
            timeoutMs: 2_000,
          });
          throw new Error(`Expected redirect ${redirectCode} to fail`);
        } catch (err) {
          expect(err).toBeInstanceOf(WebhookDeliveryError);
          expect((err as WebhookDeliveryError).statusCode).toBe(redirectCode);
          expect((err as WebhookDeliveryError).message).not.toContain("super-secret");
        }
        expect(hits).toBe(1);
      } finally {
        srv.stop(true);
      }
    }

    // 3. Network error containing URL credentials is sanitized
    const errProvider = new WebhookNotifierProvider({
      fetchImpl: async (input) => {
        throw new Error(`ECONNREFUSED connecting to ${String(input)}`);
      },
    });
    try {
      await errProvider.deliver({
        channel: {
          id: "nch_err",
          orgId: "org_1",
          type: "webhook",
          name: "Err Hook",
          enabled: true,
          events: ["agent.message.created"],
          config: { url: "https://hooks.example.com/secret-path?api_key=leak123", secret: "" },
          createdBy: "usr_1",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
        payload: makePayload(),
        signal: new AbortController().signal,
        timeoutMs: 1_000,
      });
      throw new Error("Expected network error");
    } catch (err) {
      expect(err).toBeInstanceOf(WebhookDeliveryError);
      const msg = (err as WebhookDeliveryError).message;
      expect(msg).not.toContain("secret-path");
      expect(msg).not.toContain("leak123");
      expect(msg).toContain("[redacted-url]");
    }
  });

  test("D-40: preserves and compacts message.replyTo and message.attachments, dropping on >8KB overflow", () => {
    const { buildMessageWebhookBasePayload } =
      require("../src/server/dispatcher-payloads.ts") as typeof import("../src/server/dispatcher-payloads.ts");
    const base = buildMessageWebhookBasePayload(
      {
        id: "msg_2",
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        senderType: "agent",
        senderId: "agt_1",
        kind: "text",
        body: "Reply text",
        metadata: { thinking: "secret", runId: "run_1" },
        replyToId: "msg_1",
        replyTo: {
          id: "msg_1",
          senderType: "user",
          senderId: "usr_1",
          senderName: "Alice",
          body: "A".repeat(120),
        },
        attachments: [
          {
            id: "att_1",
            messageId: "msg_2",
            filename: "report.md",
            contentType: "text/markdown",
            kind: "text",
            sizeBytes: 100,
            createdAt: 1000,
          },
        ],
        createdAt: 1000,
        updatedAt: 1000,
      },
      "Coder",
      2000,
    );

    const compact = JSON.parse(
      serializeCompactWebhookPayload({ ...base, delivery: "dlv_1" }),
    ) as WebhookNotificationPayload;
    expect(compact.message?.replyTo?.id).toBe("msg_1");
    expect(compact.message?.replyTo?.body.length).toBeLessThanOrEqual(50);
    expect(compact.message?.attachments?.[0]?.id).toBe("att_1");

    // > 8KB overflow drops metadata, replyTo, and attachments cleanly
    const hugeBase = buildMessageWebhookBasePayload(
      {
        id: "msg_3",
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        senderType: "agent",
        senderId: "agt_1",
        kind: "text",
        body: "Short",
        metadata: { huge: "X".repeat(9000) },
        replyToId: "msg_1",
        replyTo: {
          id: "msg_1",
          senderType: "user",
          senderId: "usr_1",
          body: "Parent",
        },
        attachments: [
          {
            id: "att_1",
            messageId: "msg_3",
            filename: "report.md",
            contentType: "text/markdown",
            kind: "text",
            sizeBytes: 100,
            createdAt: 1000,
          },
        ],
        createdAt: 1000,
        updatedAt: 1000,
      },
      "Coder",
      2000,
    );
    const minimal = JSON.parse(
      serializeCompactWebhookPayload({ ...hugeBase, delivery: "dlv_2" }),
    ) as WebhookNotificationPayload;
    expect(minimal.message?.metadata).toBeUndefined();
    expect(minimal.message?.replyTo).toBeUndefined();
    expect(minimal.message?.attachments).toBeUndefined();
  });
});
