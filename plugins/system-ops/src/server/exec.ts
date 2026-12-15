const MAX_OUTPUT_BYTES = 16 * 1024;
const DEFAULT_SPAWN_TIMEOUT_MS = 15_000;

export interface ExecCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  notFound: boolean;
  error?: string;
}

export type ExecCommandFn = (
  cmd: string,
  args: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<ExecCommandResult>;

export function combineAbortSignals(
  signals: Array<AbortSignal | undefined>,
  timeoutMs: number,
): AbortSignal {
  const active = signals.filter((s): s is AbortSignal => Boolean(s));
  active.push(AbortSignal.timeout(timeoutMs));
  return AbortSignal.any(active);
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  const onAbort = () => {
    void reader.cancel();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (output.length < MAX_OUTPUT_BYTES && !signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        output += decoder.decode(value, { stream: true });
      }
    }
    output += decoder.decode();
  } catch {
    // ignore read errors on aborted subprocesses
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return output.slice(0, MAX_OUTPUT_BYTES);
}

export async function defaultExecCommand(
  cmd: string,
  args: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number },
): Promise<ExecCommandResult> {
  const combined = combineAbortSignals([opts.signal], opts.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS);
  if (combined.aborted) {
    return { exitCode: -1, stdout: "", stderr: "", notFound: false, error: "Aborted" };
  }

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([cmd, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
  } catch (err) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: "",
      notFound: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let onAbort: (() => void) | undefined;
  const abortedPromise = new Promise<number>((resolve) => {
    onAbort = () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore already-exited process
      }
      resolve(-1);
    };
  });
  if (onAbort) {
    combined.addEventListener("abort", onAbort, { once: true });
    if (combined.aborted) {
      onAbort();
    }
  }

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readStreamBounded(
        typeof proc.stdout === "number" || !proc.stdout ? null : proc.stdout,
        combined,
      ),
      readStreamBounded(
        typeof proc.stderr === "number" || !proc.stderr ? null : proc.stderr,
        combined,
      ),
      Promise.race([proc.exited, abortedPromise]),
    ]);
    return {
      exitCode,
      stdout,
      stderr,
      notFound: false,
      ...(combined.aborted ? { error: "Aborted" } : {}),
    };
  } finally {
    if (onAbort) {
      combined.removeEventListener("abort", onAbort);
    }
  }
}
