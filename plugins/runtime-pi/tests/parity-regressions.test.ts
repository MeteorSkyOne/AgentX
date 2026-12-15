import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Agent,
  AgentRuntimeProvider,
  RuntimeEvent,
  StartSessionRequest,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createPiRuntimePlugin, renderPiPrompt } from "../src/index.ts";
import { ensurePiSubagentConfig, listPiCommands } from "../src/inspect-commands.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = Date.now();
  return {
    id: "agt_pi_reg",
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
    ...overrides,
  };
}

function makeWorkspace(path: string): Workspace {
  const now = Date.now();
  return {
    id: "wks_1",
    orgId: "org_1",
    type: "local",
    name: "WS",
    path,
    config: {},
    createdBy: "usr_1",
    createdAt: now,
    updatedAt: now,
  };
}

function makeReq(
  workspacePath: string,
  overrides: Partial<StartSessionRequest> = {},
): StartSessionRequest {
  return {
    agentId: "agt_pi_reg",
    workspacePath,
    model: "",
    effort: "",
    permissionMode: "default",
    fastMode: false,
    yoloMode: false,
    systemPrompt: "",
    systemPromptMode: "append",
    env: {},
    runtimeConfig: {},
    sessionKey: "channel:chn_pi_1:agt_pi_reg",
    ...overrides,
  };
}

describe("plugins/runtime-pi parity regressions (D-26, D-33, D-41b)", () => {
  test("D-26: renderPiPrompt renders non-image attachment references and empty-prompt fallback", () => {
    const fileAtt = {
      id: "att_file",
      filename: "report.csv",
      contentType: "text/csv",
      kind: "file" as const,
      sizeBytes: 128,
      localPath: "/tmp/report.csv",
    };
    const imgAtt = {
      id: "att_img",
      filename: "chart.png",
      contentType: "image/png",
      kind: "image" as const,
      sizeBytes: 64,
      localPath: "/tmp/chart.png",
    };

    const withFile = renderPiPrompt({
      prompt: "Summarize data",
      context: "History block",
      attachments: [fileAtt, imgAtt],
    });
    expect(withFile).toContain("History block\n\nCurrent user message:\nSummarize data");
    expect(withFile).toContain("Attachments available to this agent:");
    expect(withFile).toContain("- report.csv (file, text/csv, 128 bytes): /tmp/report.csv");
    expect(withFile).not.toContain("/tmp/chart.png");

    // Empty prompt with image-only attachment falls back to v1 prompt + attachment text
    const emptyWithImage = renderPiPrompt({
      prompt: "   ",
      attachments: [imgAtt],
    });
    expect(emptyWithImage).toContain("Please review the attached file(s).");
    expect(emptyWithImage).toContain("- chart.png (image, image/png, 64 bytes): /tmp/chart.png");

    // Non-empty prompt with image-only attachment keeps clean prompt text (images sent via cmd.images)
    const cleanWithImage = renderPiPrompt({
      prompt: "TOOLS_SUBAGENT_USAGE",
      attachments: [imgAtt],
    });
    expect(cleanWithImage).toBe("TOOLS_SUBAGENT_USAGE");
  });

  test("D-33(a): ensurePiSubagentConfig writes asyncByDefault=false without overwriting explicit user preference", () => {
    const dir = makeTempDir("pi-subagent-cfg-");
    const cfgPath = join(dir, "extensions", "subagent", "config.json");

    // Creates file when missing
    ensurePiSubagentConfig({}, { PI_CODING_AGENT_DIR: dir });
    expect(existsSync(cfgPath)).toBe(true);
    expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toEqual({ asyncByDefault: false });

    // Preserves other keys when adding asyncByDefault
    const dir2 = makeTempDir("pi-subagent-merge-");
    const cfgPath2 = join(dir2, "extensions", "subagent", "config.json");
    mkdirSync(join(dir2, "extensions", "subagent"), { recursive: true });
    writeFileSync(cfgPath2, JSON.stringify({ concurrency: 4 }));
    ensurePiSubagentConfig({}, { PI_CODING_AGENT_DIR: dir2 });
    expect(JSON.parse(readFileSync(cfgPath2, "utf8"))).toEqual({
      concurrency: 4,
      asyncByDefault: false,
    });

    // Never overwrites explicit user asyncByDefault: true
    writeFileSync(cfgPath2, JSON.stringify({ asyncByDefault: true, concurrency: 2 }));
    ensurePiSubagentConfig({}, { PI_CODING_AGENT_DIR: dir2 });
    expect(JSON.parse(readFileSync(cfgPath2, "utf8"))).toEqual({
      asyncByDefault: true,
      concurrency: 2,
    });

    // Disabled when subagentForeground: false
    const dir3 = makeTempDir("pi-subagent-off-");
    ensurePiSubagentConfig({ subagentForeground: false }, { PI_CODING_AGENT_DIR: dir3 });
    expect(existsSync(join(dir3, "extensions", "subagent", "config.json"))).toBe(false);
  });

  test("D-33(b) & D-41(b): listCommands queries get_commands RPC pre-session, getLimits forwards configured command, and resetIdle closes only idle processes", async () => {
    const dir = makeTempDir("pi-parity-");
    const agentDir = join(dir, "agent");
    const extDir = join(dir, "ext");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(extDir, { recursive: true });

    const mockPi = join(dir, "mock-pi.ts");
    await Bun.write(
      mockPi,
      `
const decoder = new TextDecoder();
let buf = "";
const args = process.argv.slice(2);
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_commands") {
      const hasCustomExt = args.includes("--no-session") && args.includes("custom.ts");
      send({
        id: msg.id,
        type: "response",
        command: "get_commands",
        success: true,
        data: {
          commands: hasCustomExt
            ? [
                { name: "askdemo", description: "Ask demo", source: "extension" },
                { name: "review", description: "Review code", source: "prompt" },
              ]
            : [],
        },
      });
    } else if (msg.type === "get_state") {
      send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "pi_s1", model: { id: "m1" }, thinkingLevel: "low" } });
    } else if (msg.type === "get_available_models") {
      send({ id: msg.id, type: "response", command: "get_available_models", success: true, data: { models: [{ id: "m1" }] } });
    } else if (msg.type === "get_available_thinking_levels") {
      send({ id: msg.id, type: "response", command: "get_available_thinking_levels", success: true, data: { levels: ["low"] } });
    } else if (msg.type === "get_session_stats") {
      send({ id: msg.id, type: "response", command: "get_session_stats", success: true, data: {} });
    } else if (msg.type === "prompt") {
      const text = msg.message ?? "";
      if (text.startsWith("/agentx-mode")) {
        send({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
        continue;
      }
      send({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      const finish = () => {
        const reply = text.includes("HOLD_BUSY") ? "PI_BUSY_OK" : "PI_IDLE_OK";
        send({ type: "message_start", message: { role: "assistant" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
        send({ type: "message_end", message: { role: "assistant", model: "m1", stopReason: "stop", content: [{ type: "text", text: reply }] } });
        send({ type: "agent_settled", aborted: false });
      };
      if (text.includes("HOLD_BUSY")) setTimeout(finish, 800);
      else finish();
    } else {
      send({ id: msg.id, type: "response", command: msg.type, success: true, data: {} });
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
      createPiRuntimePlugin({
        command: process.execPath,
        prefixArgs: [mockPi],
        agentDir,
        extensionDir: extDir,
        extraArgs: ["-e", "custom.ts"],
        noExtensions: true,
        noSkills: true,
        noMcp: true,
        offline: true,
      }),
    );
    await host.start();

    try {
      const rt = runtimes.get("pi");
      if (!rt) throw new Error("missing pi runtime");
      const agent = makeAgent({ env: { PI_CODING_AGENT_DIR: agentDir } });
      const workspace = makeWorkspace(dir);

      // Pre-session listCommands works before any startSession()!
      const commands = await rt.listCommands?.({ agent, workspace });
      expect(commands).toEqual([
        { name: "askdemo", description: "Ask demo", source: "extension" },
        { name: "review", description: "Review code", source: "prompt" },
      ]);

      // getLimits includes configured command name
      const limits = await rt.getLimits?.({ agent, workspace, force: true });
      expect(limits?.available).toBe(false);
      expect(limits?.error).toContain(process.execPath);

      // Idle session triggers ensurePiSubagentConfig on startSession
      const sIdle = await rt.startSession(
        makeReq(dir, {
          sessionKey: "channel:pi_idle:agt_pi_reg",
          env: { PI_CODING_AGENT_DIR: agentDir },
        }),
      );
      expect(existsSync(join(agentDir, "extensions", "subagent", "config.json"))).toBe(true);
      const evIdle: RuntimeEvent[] = [];
      const pIdle = sIdle.send({ prompt: "HI", attachments: [] });
      for await (const ev of sIdle.events()) evIdle.push(ev);
      await pIdle;
      expect(evIdle.some((e) => e.type === "completed" && e.text === "PI_IDLE_OK")).toBe(true);
      await sIdle.close();

      // Busy session stays alive across resetIdle while idle session is evicted
      const sBusy = await rt.startSession(
        makeReq(dir, {
          sessionKey: "channel:pi_busy:agt_pi_reg",
          env: { PI_CODING_AGENT_DIR: agentDir },
        }),
      );
      const evBusy: RuntimeEvent[] = [];
      const pBusy = sBusy.send({ prompt: "HOLD_BUSY", attachments: [] });
      await Bun.sleep(40);
      expect(sBusy.isAlive()).toBe(true);

      await rt.resetIdle?.();

      expect(sIdle.isAlive()).toBe(false);
      expect(sBusy.isAlive()).toBe(true);
      for await (const ev of sBusy.events()) evBusy.push(ev);
      await pBusy;
      expect(evBusy.some((e) => e.type === "completed" && e.text === "PI_BUSY_OK")).toBe(true);
      await sBusy.close();

      // Aborted listPiCommands returns [] immediately
      const ac = new AbortController();
      ac.abort();
      const abortedCmds = await listPiCommands(process.execPath, { prefixArgs: [mockPi] }, "", {
        agent,
        workspace,
        signal: ac.signal,
      });
      expect(abortedCmds).toEqual([]);
    } finally {
      await host.close();
    }
  });
});
