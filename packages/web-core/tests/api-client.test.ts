import { afterEach, describe, expect, test } from "bun:test";
import {
  downloadAttachment,
  fetchAttachmentBlob,
  uploadMultipartWithProgress,
} from "../src/api/attachments.ts";
import { createApiClient } from "../src/api/client.ts";
import { buildKernelWsUrl, computeReconnectDelayMs } from "../src/api/wsClient.ts";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

describe("API client & attachments transport", () => {
  const originalXhr = globalThis.XMLHttpRequest;

  afterEach(() => {
    globalThis.XMLHttpRequest = originalXhr;
  });

  test("wires preferences, message edit/delete/retry, process detail, skills, context, subagent stop, and admin endpoints", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: unknown }> = [];
    const customFetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      calls.push({ url, method, headers, body: init?.body });
      if (method === "DELETE" && !url.includes("/queue/")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/export")) {
        return new Response("# Exported Thread\n", {
          status: 200,
          headers: { "Content-Type": "text/markdown" },
        });
      }
      return new Response(JSON.stringify({ ok: true, id: "mock-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const api = createApiClient(() => "tok_123", "http://localhost:3000", customFetch);

    await api.preferences();
    await api.updatePreferences({ showTtft: false, hideAvatars: true });
    await api.sendMessage("channel", "ch_1", "hello", { replyToId: "msg_0" });
    await api.updateMessage("msg_1", "edited");
    await api.deleteMessage("msg_1");
    await api.processItemDetail("msg_1", 2);
    await api.retryRun("channel", "ch_1", "msg_2");
    await api.conversationContext("channel", "ch_1");
    await api.conversationSkills("channel", "ch_1");
    await api.stopSubagent("channel", "ch_1", { subagentId: "call_1" });
    await api.threadMembers("thr_1");
    await api.setThreadMembers("thr_1", [{ agentId: "ag_1" }]);
    await api.updateThread("thr_1", { title: "New title" });
    await api.archiveThread("thr_1");
    const md = await api.exportThreadMarkdown("thr_1", true);
    expect(md).toContain("# Exported Thread");
    await api.updateProject("prj_1", { name: "Renamed" });
    await api.deleteProject("prj_1");
    await api.projectSearch("prj_1", "hello", 10);
    await api.updateChannel("ch_1", { name: "general-2" });
    await api.archiveChannel("ch_1");
    await api.updateAgent("ag_1", {
      name: "Bot 2",
      envPatch: { set: { FOO: "bar" }, unset: ["OLD"] },
    });
    await api.updateAgent("ag_1", { handle: "renamed", envPatch: { set: { A: "1" }, unset: [] } });
    expect(JSON.parse(String(calls.at(-1)?.body))).toEqual({
      handle: "renamed",
      envPatch: { set: { A: "1" }, unset: [] },
    });
    await api.agentEnv("ag_1", new AbortController().signal);
    expect(calls.at(-1)).toMatchObject({
      url: "http://localhost:3000/api/core/agents/ag_1/env",
      method: "GET",
    });
    await api.deleteAgent("ag_1");
    await api.agentLimits("ag_1");
    await api.agentChannels("ag_1");
    await api.mcpSetup();

    // Cover remaining core client methods
    await api.authStatus();
    await api.setupAdmin({
      setupToken: "st",
      username: "admin",
      displayName: "Admin",
      password: "pw",
    });
    await api.login("admin", "pw");
    await api.logout();
    await api.me();
    await api.orgs();
    await api.workspaces("org_1");
    await api.createWorkspace("org_1", { name: "ws", path: "/repo" });
    await api.projects("org_1");
    await api.createProject("org_1", { name: "prj", workspaceId: "ws_1" });
    await api.agents("org_1");
    await api.createAgent("org_1", {
      kind: "claude",
      name: "Bot",
      handle: "bot",
      configWorkspaceId: "ws_1",
    });
    await api.channels("prj_1");
    await api.createChannel("prj_1", { name: "general", type: "text" });
    await api.updateChannelSettings("ch_1", { teamMaxBatches: 2, teamMaxRuns: 4 });
    await api.threads("ch_1");
    await api.createThread("ch_1", "Thread title");
    await api.createThread("ch_1", { title: "Thread with body", body: "Initial" });
    await api.channelMembers("ch_1");
    await api.setChannelMembers("ch_1", [{ agentId: "ag_1" }]);
    await api.messages("channel", "ch_1", { limit: 30, before: "msg_1" });
    await api.activeRuns("channel", "ch_1");
    await api.queuedPrompts("channel", "ch_1");
    await api.steerQueuedPrompt("channel", "ch_1", "q_1");
    await api.deleteQueuedPrompt("channel", "ch_1", "q_1");
    await api.pendingInputRequests("channel", "ch_1");
    await api.respondToQuestion("channel", "ch_1", "q_1", "yes");
    await api.cancelRun("channel", "ch_1", "ag_1");
    await api.cancelRun("channel", "ch_1");
    await api.backgroundTasks("channel", "ch_1");
    await api.backgroundTaskOutput("channel", "ch_1", "ag_1", "t_1");
    await api.stopBackgroundTask("channel", "ch_1", "ag_1", "t_1");
    await api.runtimes();
    await api.commands();
    await api.plugins();
    await api.fetchAttachmentBlob("att_1");
    await api.downloadAttachment({ id: "att_1", filename: "a.txt" });

    // Error paths
    const errFetch = (async () => new Response("bad", { status: 400 })) as unknown as typeof fetch;
    const errApi = createApiClient(() => null, "http://localhost:3000", errFetch);
    await expect(errApi.me()).rejects.toThrow("HTTP 400");
    await expect(errApi.deleteMessage("m_1")).rejects.toThrow("HTTP 400");
    await expect(errApi.exportThreadMarkdown("thr_1")).rejects.toThrow("HTTP 400");
    await expect(errApi.fetchAttachmentBlob("att_1")).rejects.toThrow("HTTP 400");

    expect(calls.length).toBeGreaterThanOrEqual(24);
    for (const c of calls) {
      expect(c.headers.get("authorization")).toBe("Bearer tok_123");
    }
    expect(
      calls.some((c) => c.url.endsWith("/api/core/me/preferences") && c.method === "GET"),
    ).toBe(true);
    expect(
      calls.some((c) => c.url.endsWith("/api/core/me/preferences") && c.method === "PUT"),
    ).toBe(true);
    expect(
      calls.some((c) => c.url.endsWith("/api/core/messages/msg_1") && c.method === "PATCH"),
    ).toBe(true);
    expect(
      calls.some((c) => c.url.endsWith("/api/core/messages/msg_1") && c.method === "DELETE"),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.url.endsWith("/api/core/messages/msg_1/process-items/2") && c.method === "GET",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.url.endsWith("/api/core/conversations/channel/ch_1/retry") && c.method === "POST",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.url.endsWith("/api/core/conversations/channel/ch_1/context") && c.method === "GET",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.url.endsWith("/api/core/conversations/channel/ch_1/skills") && c.method === "GET",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.url.endsWith("/api/core/conversations/channel/ch_1/subagents/stop") &&
          c.method === "POST",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.url.includes("/api/core/threads/thr_1/export") && c.url.includes("process=1"),
      ),
    ).toBe(true);
  });

  test("uploads multipart files with XHR progress reporting and supports abort", async () => {
    const progressEvents: Array<{ loaded: number; total: number; percent: number }> = [];
    let openedUrl = "";
    let openedMethod = "";
    let authHeader = "";

    class MockXhr {
      upload = {
        onprogress: null as ((ev: ProgressEvent) => void) | null,
      };
      status = 201;
      responseText = JSON.stringify({ id: "msg_upload_1", body: "with file" });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      private headers = new Map<string, string>();
      open(method: string, url: string) {
        openedMethod = method;
        openedUrl = url;
      }
      setRequestHeader(k: string, v: string) {
        this.headers.set(k.toLowerCase(), v);
      }
      send(_body: FormData) {
        authHeader = this.headers.get("authorization") ?? "";
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 50,
          total: 100,
        } as ProgressEvent);
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 100,
          total: 100,
        } as ProgressEvent);
        this.onload?.();
      }
      abort() {
        this.onabort?.();
      }
    }

    globalThis.XMLHttpRequest = MockXhr as unknown as typeof XMLHttpRequest;

    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    const form = new FormData();
    form.append("body", "with file");
    form.append("files", file);

    const res = await uploadMultipartWithProgress<{ id: string; body: string }>({
      url: "http://localhost:3000/api/core/conversations/channel/ch_1/messages",
      formData: form,
      token: "tok_abc",
      onUploadProgress: (p) => progressEvents.push(p),
    });

    expect(openedMethod).toBe("POST");
    expect(openedUrl).toBe("http://localhost:3000/api/core/conversations/channel/ch_1/messages");
    expect(authHeader).toBe("Bearer tok_abc");
    expect(res.id).toBe("msg_upload_1");
    expect(progressEvents).toEqual([
      { loaded: 50, total: 100, percent: 50 },
      { loaded: 100, total: 100, percent: 100 },
    ]);
  });

  test("fetches attachment blob with Bearer token and triggers download cleanup", async () => {
    const fetched: Array<{ url: string; auth: string | null }> = [];
    const customFetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const auth = new Headers(init?.headers).get("authorization");
      fetched.push({ url, auth });
      return new Response("file-bytes", { status: 200, headers: { "Content-Type": "text/plain" } });
    }) as typeof fetch;

    const blob = await fetchAttachmentBlob(
      "http://localhost:3000",
      "att_1",
      () => "tok_blob",
      customFetch,
    );
    expect(await blob.text()).toBe("file-bytes");
    expect(fetched[0]).toEqual({
      url: "http://localhost:3000/api/core/attachments/att_1/content",
      auth: "Bearer tok_blob",
    });

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => {
      const u = "blob:mock-dl-1";
      createdUrls.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revokedUrls.push(u);
    };

    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => {
      fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    try {
      await downloadAttachment(
        "http://localhost:3000",
        { id: "att_1", filename: "report.txt" },
        () => "tok_blob",
        customFetch,
      );
      expect(createdUrls).toEqual(["blob:mock-dl-1"]);
      expect(revokedUrls).toEqual(["blob:mock-dl-1"]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("builds kernel WS URL and reconnect backoff", () => {
    expect(buildKernelWsUrl("tok+1", "https://example.com")).toBe(
      "wss://example.com/api/ws?token=tok%2B1",
    );
    expect(buildKernelWsUrl("tok", "http://localhost:3000")).toBe(
      "ws://localhost:3000/api/ws?token=tok",
    );
    expect(buildKernelWsUrl("tok")).toContain("ws://localhost/api/ws?token=tok");
    expect(computeReconnectDelayMs(0)).toBe(250);
    expect(computeReconnectDelayMs(1)).toBe(500);
    expect(computeReconnectDelayMs(10)).toBe(3000);
  });

  test("covers multipart XHR error/abort/pre-aborted/non-computable/invalid-json and client file uploads", async () => {
    class ConfigurableMockXhr {
      static mode: "ok" | "http-err" | "bad-json" | "net-err" | "non-computable" = "ok";
      upload = {
        onprogress: null as ((ev: ProgressEvent) => void) | null,
      };
      status = 200;
      responseText = JSON.stringify({ id: "msg_up_2", thread: { id: "thr_up" } });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      send() {
        if (ConfigurableMockXhr.mode === "non-computable") {
          this.upload.onprogress?.({
            lengthComputable: false,
            loaded: 10,
            total: 0,
          } as ProgressEvent);
          this.onload?.();
          return;
        }
        if (ConfigurableMockXhr.mode === "http-err") {
          this.status = 500;
          this.responseText = "boom";
          this.onload?.();
          return;
        }
        if (ConfigurableMockXhr.mode === "bad-json") {
          this.status = 200;
          this.responseText = "{invalid";
          this.onload?.();
          return;
        }
        if (ConfigurableMockXhr.mode === "net-err") {
          this.onerror?.();
          return;
        }
        this.onload?.();
      }
      abort() {
        this.onabort?.();
      }
    }

    globalThis.XMLHttpRequest = ConfigurableMockXhr as unknown as typeof XMLHttpRequest;
    const progress: Array<{ loaded: number; total: number; percent: number }> = [];
    const file = new File(["abc"], "a.txt", { type: "text/plain" });

    // Pre-aborted signal
    const preAc = new AbortController();
    preAc.abort();
    await expect(
      uploadMultipartWithProgress({
        url: "http://localhost:3000/upload",
        formData: new FormData(),
        token: null,
        signal: preAc.signal,
      }),
    ).rejects.toThrow("Upload aborted");

    // Abort mid-flight
    class HangingXhr extends ConfigurableMockXhr {
      override send() {}
    }
    globalThis.XMLHttpRequest = HangingXhr as unknown as typeof XMLHttpRequest;
    const midAc = new AbortController();
    const midPromise = uploadMultipartWithProgress({
      url: "http://localhost:3000/upload",
      formData: new FormData(),
      token: null,
      signal: midAc.signal,
    });
    midAc.abort();
    await expect(midPromise).rejects.toThrow("Upload aborted");

    // Non-computable progress + client sendMessage/createThread with files
    globalThis.XMLHttpRequest = ConfigurableMockXhr as unknown as typeof XMLHttpRequest;
    ConfigurableMockXhr.mode = "non-computable";
    await uploadMultipartWithProgress({
      url: "http://localhost:3000/upload",
      formData: new FormData(),
      token: "t",
      onUploadProgress: (p) => progress.push(p),
    });
    expect(progress[0]).toEqual({ loaded: 10, total: 0, percent: 0 });

    ConfigurableMockXhr.mode = "ok";
    const api = createApiClient(() => "tok", "http://localhost:3000");
    await api.sendMessage("channel", "ch_1", "hi", { replyToId: "m0", files: [file] });
    await api.createThread("ch_1", { title: "T", body: "B", files: [file] });

    ConfigurableMockXhr.mode = "http-err";
    await expect(
      uploadMultipartWithProgress({
        url: "http://localhost/u",
        formData: new FormData(),
        token: null,
      }),
    ).rejects.toThrow("HTTP 500");

    ConfigurableMockXhr.mode = "bad-json";
    await expect(
      uploadMultipartWithProgress({
        url: "http://localhost/u",
        formData: new FormData(),
        token: null,
      }),
    ).rejects.toThrow("Invalid JSON response");

    ConfigurableMockXhr.mode = "net-err";
    await expect(
      uploadMultipartWithProgress({
        url: "http://localhost/u",
        formData: new FormData(),
        token: null,
      }),
    ).rejects.toThrow("Network error");

    const errFetch = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    await expect(
      downloadAttachment(
        "http://localhost:3000",
        { id: "a1", filename: "f.txt" },
        () => null,
        errFetch,
      ),
    ).rejects.toThrow("HTTP 404");

    const rejectTextFetch = (async () =>
      ({
        ok: false,
        status: 502,
        text: () => Promise.reject(new Error("stream broken")),
      }) as unknown as Response) as unknown as typeof fetch;
    await expect(
      fetchAttachmentBlob("http://localhost:3000", "a1", () => null, rejectTextFetch),
    ).rejects.toThrow("HTTP 502");
    await expect(
      downloadAttachment("http://localhost:3000", { id: "a1" }, () => null, rejectTextFetch),
    ).rejects.toThrow("HTTP 502");
  });
});
