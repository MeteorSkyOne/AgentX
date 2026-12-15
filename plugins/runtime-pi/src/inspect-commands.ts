import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Agent, RuntimeCommandDescriptor, Workspace } from "@agentx/plugin-sdk";
import type { PiRuntimeOptions } from "./protocol.ts";

const SUBAGENT_CONFIG_REL_PATH = join("extensions", "subagent", "config.json");
const MAX_COMMANDS_STDOUT_BYTES = 512 * 1024;
const DEFAULT_LIST_COMMANDS_TIMEOUT_MS = 5_000;

export function resolvePiAgentDir(
  options: PiRuntimeOptions,
  reqEnv: Record<string, string>,
): string {
  const fromReq = reqEnv.PI_CODING_AGENT_DIR?.trim();
  if (fromReq) return fromReq;
  const fromOptsEnv = options.env?.PI_CODING_AGENT_DIR?.trim();
  if (fromOptsEnv) return fromOptsEnv;
  const fromOpts = options.agentDir?.trim();
  if (fromOpts) return fromOpts;
  const fromProcess = process.env.PI_CODING_AGENT_DIR?.trim();
  if (fromProcess) return fromProcess;
  if (options.prefixArgs?.length) return "";
  return join(homedir(), ".pi", "agent");
}

/**
 * Writes `asyncByDefault: false` into `extensions/subagent/config.json` when the key is unset,
 * matching v1 `ensureSubagentConfig`. Never overwrites an explicit user preference.
 */
export function ensurePiSubagentConfig(
  options: PiRuntimeOptions,
  reqEnv: Record<string, string>,
): void {
  const foreground =
    options.subagentForeground ?? process.env.AGENTX_PI_SUBAGENTS_FOREGROUND !== "false";
  if (!foreground) return;

  const agentDir = resolvePiAgentDir(options, reqEnv);
  if (!agentDir) return;

  const configPath = join(agentDir, SUBAGENT_CONFIG_REL_PATH);
  let config: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, "utf8").trim();
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return;
        }
        config = parsed as Record<string, unknown>;
      }
    } catch {
      return;
    }
  }

  if (Object.hasOwn(config, "asyncByDefault")) {
    return;
  }

  config.asyncByDefault = false;
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`, "utf8");
  } catch {
    // Non-fatal matching v1
  }
}

export function buildPiListCommandsArgs(
  options: PiRuntimeOptions,
  extensionPath: string,
): string[] {
  const args: string[] = [...(options.prefixArgs ?? []), "--mode", "rpc", "--no-session"];
  const agentDir = options.agentDir?.trim();
  if (agentDir) args.push("--agent-dir", agentDir);
  if (options.noExtensions) args.push("--no-extensions");
  if (extensionPath) args.push("-e", extensionPath);
  if (options.noSkills) args.push("--no-skills");
  if (options.noMcp) args.push("--no-mcp");
  if (options.offline) args.push("--offline");
  if (options.extraArgs?.length) {
    args.push(...options.extraArgs);
  }
  return args;
}

function parseCommandsResponse(rec: Record<string, unknown>): RuntimeCommandDescriptor[] {
  if (rec.success !== true) return [];
  const data =
    typeof rec.data === "object" && rec.data !== null
      ? (rec.data as Record<string, unknown>)
      : null;
  const rawList = Array.isArray(data?.commands) ? data.commands : [];
  const out: RuntimeCommandDescriptor[] = [];
  for (const item of rawList) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!name) continue;
    const description = typeof obj.description === "string" ? obj.description : undefined;
    const source = typeof obj.source === "string" ? obj.source : undefined;
    out.push({
      name,
      ...(description ? { description } : {}),
      ...(source ? { source } : {}),
    });
  }
  return out;
}

export async function listPiCommands(
  command: string,
  options: PiRuntimeOptions,
  extensionPath: string,
  ctx: { agent: Agent; workspace: Workspace; signal?: AbortSignal },
): Promise<RuntimeCommandDescriptor[]> {
  const timeoutMs = options.startupTimeoutMs
    ? Math.min(options.startupTimeoutMs, 10_000)
    : DEFAULT_LIST_COMMANDS_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  if (combined.aborted) return [];

  const reqId = "agentx-get-commands";
  const args = buildPiListCommandsArgs(options, extensionPath);
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let onAbort: (() => void) | undefined;

  const killChild = () => {
    try {
      proc?.kill("SIGKILL");
    } catch {
      // ignore
    }
  };

  try {
    proc = Bun.spawn([command, ...args], {
      cwd: ctx.workspace.path || ".",
      env: {
        ...process.env,
        PI_SKIP_VERSION_CHECK: "1",
        ...(options.env ?? {}),
        ...ctx.agent.env,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });

    const abortPromise = new Promise<RuntimeCommandDescriptor[]>((resolve) => {
      onAbort = () => {
        killChild();
        resolve([]);
      };
    });
    if (onAbort) combined.addEventListener("abort", onAbort, { once: true });

    const stdin = proc.stdin;
    if (stdin && typeof stdin !== "number") {
      stdin.write(`${JSON.stringify({ id: reqId, type: "get_commands" })}\n`);
      await stdin.flush();
    }

    const readPromise = (async (): Promise<RuntimeCommandDescriptor[]> => {
      const stdout = proc?.stdout;
      if (!stdout || typeof stdout === "number") return [];
      const reader = stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let totalBytes = 0;
      try {
        while (!combined.aborted && totalBytes < MAX_COMMANDS_STDOUT_BYTES) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          buf += decoder.decode(value, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              try {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                if (parsed.type === "response" && parsed.id === reqId) {
                  return parseCommandsResponse(parsed);
                }
              } catch {
                // ignore non-json stdout
              }
            }
            nl = buf.indexOf("\n");
          }
        }
        buf += decoder.decode();
        if (buf.trim()) {
          try {
            const parsed = JSON.parse(buf.trim()) as Record<string, unknown>;
            if (parsed.type === "response" && parsed.id === reqId) {
              return parseCommandsResponse(parsed);
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore read error on kill
      } finally {
        reader.releaseLock();
      }
      return [];
    })();

    return await Promise.race([readPromise, abortPromise]);
  } catch {
    return [];
  } finally {
    if (onAbort) combined.removeEventListener("abort", onAbort);
    killChild();
  }
}
