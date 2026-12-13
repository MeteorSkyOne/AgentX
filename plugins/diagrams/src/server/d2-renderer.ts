import { MAX_DIAGRAM_SVG_BYTES } from "../schema.ts";
import { DiagramRenderError } from "./svg-sanitizer.ts";

const DEFAULT_D2_COMMAND = "d2";
const DEFAULT_D2_TIMEOUT_MS = 10_000;
const MAX_D2_STDERR_BYTES = 64 * 1024;
const KILL_GRACE_MS = 250;

export interface D2CliRendererOptions {
  command?: string;
  timeoutMs?: number;
  maxSvgBytes?: number;
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

async function killProcessGroup(pid: number): Promise<void> {
  if (pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }

  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline && isProcessGroupAlive(pid)) {
    await Bun.sleep(15);
  }

  if (isProcessGroupAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onExceeded?: () => void,
): Promise<{ text: string; exceeded: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        exceeded = true;
        onExceeded?.();
        await reader.cancel().catch(() => {});
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // stream canceled or killed
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), exceeded };
}

export class D2CliRenderer {
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly maxSvgBytes: number;

  constructor(options: D2CliRendererOptions = {}) {
    const envCmd = process.env.AGENTX_D2_COMMAND?.trim();
    this.command = options.command?.trim() || envCmd || DEFAULT_D2_COMMAND;
    this.timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_D2_TIMEOUT_MS);
    this.maxSvgBytes = Math.max(1024, options.maxSvgBytes ?? MAX_DIAGRAM_SVG_BYTES);
  }

  async render(source: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw new DiagramRenderError(503, "d2_render_aborted", "D2 render aborted");
    }

    const timeoutSec = Math.max(1, Math.round(this.timeoutMs / 1000));
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(
        [
          this.command,
          "--no-xml-tag",
          "--omit-version",
          "--timeout",
          String(timeoutSec),
          "--stdout-format",
          "svg",
          "-",
          "-",
        ],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          detached: true,
        },
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "EACCES") {
        throw new DiagramRenderError(503, "d2_command_unavailable", "D2 command unavailable");
      }
      throw new DiagramRenderError(
        503,
        "d2_command_unavailable",
        err instanceof Error ? err.message : "D2 command unavailable",
      );
    }

    let timedOut = false;
    let aborted = false;
    let outputExceeded = false;
    let killPromise: Promise<void> | null = null;

    const triggerKill = () => {
      if (!killPromise) {
        killPromise = killProcessGroup(proc.pid);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      triggerKill();
    }, this.timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      triggerKill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const stdoutStream = proc.stdout;
      const stderrStream = proc.stderr;
      const stdoutPromise =
        stdoutStream && typeof stdoutStream !== "number"
          ? readBoundedStream(stdoutStream, this.maxSvgBytes, () => {
              outputExceeded = true;
              triggerKill();
            })
          : Promise.resolve({ text: "", exceeded: false });
      const stderrPromise =
        stderrStream && typeof stderrStream !== "number"
          ? readBoundedStream(stderrStream, MAX_D2_STDERR_BYTES)
          : Promise.resolve({ text: "", exceeded: false });

      const stdin = proc.stdin;
      const stdinPromise =
        stdin && typeof stdin !== "number"
          ? (async () => {
              try {
                stdin.write(source);
                await stdin.end();
              } catch {
                // subprocess may have closed stdin early
              }
            })()
          : Promise.resolve();

      const [exitCode, stdoutRes, stderrRes] = await Promise.all([
        proc.exited,
        stdoutPromise,
        stderrPromise,
        stdinPromise,
      ]);

      if (killPromise) {
        await killPromise;
      } else if (isProcessGroupAlive(proc.pid)) {
        await killProcessGroup(proc.pid);
      }

      if (outputExceeded || stdoutRes.exceeded) {
        throw new DiagramRenderError(
          400,
          "svg_output_too_large",
          `D2 SVG output exceeds ${this.maxSvgBytes} bytes`,
        );
      }
      if (timedOut) {
        throw new DiagramRenderError(504, "d2_render_timeout", "D2 render timed out");
      }
      if (aborted) {
        throw new DiagramRenderError(503, "d2_render_aborted", "D2 render aborted");
      }
      if (exitCode !== 0) {
        const detail = stderrRes.text.trim();
        throw new DiagramRenderError(
          400,
          "d2_render_failed",
          detail ? `D2 render failed: ${detail}` : `D2 render failed (exit code ${exitCode})`,
        );
      }

      if (!stdoutRes.text.trim()) {
        throw new DiagramRenderError(400, "d2_render_failed", "D2 did not return SVG output");
      }
      return stdoutRes.text;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
