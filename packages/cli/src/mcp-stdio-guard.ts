import { dlopen, FFIType } from "bun:ffi";
import { Console } from "node:console";
import { closeSync, writeSync } from "node:fs";
import { Writable } from "node:stream";

const CONSOLE_REDIRECT_METHODS = [
  "log",
  "info",
  "warn",
  "debug",
  "error",
  "dir",
  "dirxml",
  "table",
  "trace",
  "assert",
  "count",
  "countReset",
  "group",
  "groupCollapsed",
  "groupEnd",
  "time",
  "timeLog",
  "timeEnd",
] as const;

type RedirectableConsoleMethod = (typeof CONSOLE_REDIRECT_METHODS)[number];

/**
 * Redirects all global `console` methods (including `dir`, `table`, `trace`, `group*`, etc.)
 * to `writeErr` so diagnostics never mix with JSON-RPC output (used both in-process and in CLI).
 */
export function installConsoleStderrGuard(writeErr: (text: string) => void): () => void {
  const errStream = new Writable({
    write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      const text =
        typeof chunk === "string"
          ? chunk
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk).toString("utf8")
            : String(chunk);
      writeErr(text);
      callback();
    },
  });
  const stderrConsole = new Console({ stdout: errStream, stderr: errStream });
  const target = console as unknown as Record<
    RedirectableConsoleMethod,
    (...args: unknown[]) => void
  >;
  const source = stderrConsole as unknown as Record<
    RedirectableConsoleMethod,
    (...args: unknown[]) => void
  >;
  const originals = new Map<RedirectableConsoleMethod, (...args: unknown[]) => void>();

  for (const method of CONSOLE_REDIRECT_METHODS) {
    originals.set(method, target[method]);
    const replacement = source[method];
    if (typeof replacement === "function") {
      target[method] = replacement.bind(stderrConsole);
    }
  }

  return () => {
    for (const [method, orig] of originals.entries()) {
      target[method] = orig;
    }
  };
}

const F_SETFD = 2;
const FD_CLOEXEC = 1;
const F_GETFL = 3;
const F_SETFL = 4;

function getPosixNonBlockFlag(): number {
  return process.platform === "darwin" ? 0x0004 : 0x0800;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function writeAllNonBlockingAsync(
  fd: number,
  text: string,
  signal: AbortSignal | undefined,
  isClosed: () => boolean,
  onBrokenPipe?: () => void,
  onProgress?: (bytesWritten: number) => void,
): Promise<void> {
  const buf = Buffer.from(text, "utf8");
  let offset = 0;
  let backoffMs = 1;

  while (offset < buf.length) {
    if (signal?.aborted || isClosed()) return;
    try {
      const written = writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) break;
      offset += written;
      backoffMs = 1;
      onProgress?.(written);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EINTR") continue;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        await waitAbortable(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, 25);
        continue;
      }
      if (code === "EPIPE" || code === "EBADF" || code === "ESPIPE" || code === "EINVAL") {
        onBrokenPipe?.();
      }
      throw err;
    }
  }
}

async function writeProcessStdoutAsync(
  text: string,
  signal?: AbortSignal,
  onProgress?: (bytesWritten: number) => void,
): Promise<void> {
  if (signal?.aborted) return;
  const byteLength = Buffer.byteLength(text, "utf8");
  const ok = process.stdout.write(text);
  if (ok || signal?.aborted) {
    if (!signal?.aborted) onProgress?.(byteLength);
    return;
  }
  await new Promise<void>((resolve) => {
    const cleanup = () => {
      process.stdout.off("drain", onDone);
      process.stdout.off("error", onDone);
      process.stdout.off("close", onDone);
      signal?.removeEventListener("abort", onDone);
    };
    const onDone = () => {
      cleanup();
      if (!signal?.aborted) onProgress?.(byteLength);
      resolve();
    };
    process.stdout.once("drain", onDone);
    process.stdout.once("error", onDone);
    process.stdout.once("close", onDone);
    signal?.addEventListener("abort", onDone, { once: true });
  });
}

export interface IsolatedProtocolStdoutOptions {
  onBrokenPipe?: () => void;
}

export interface IsolatedProtocolStdout {
  writeOut: (
    text: string,
    signal?: AbortSignal,
    onProgress?: (bytesWritten: number) => void,
  ) => Promise<void>;
  /** Closes the private protocol fd WITHOUT restoring fd 1 (for standalone CLI process exit). */
  close: () => void;
  /** Restores fd 1 and original fd flags, then closes private resources (for embedded calls). */
  restore: () => void;
}

/**
 * Duplicates POSIX fd 1 (`stdout`) onto a private non-blocking `FD_CLOEXEC` descriptor for
 * exclusive JSON-RPC 2.0 protocol frames, then redirects fd 1 -> fd 2 (`stderr`).
 * Uses `O_NONBLOCK` + abortable async backoff so stdout backpressure NEVER blocks the event loop,
 * allowing SIGTERM/SIGINT/cancellation to execute immediately and reap downstream process groups.
 */
export function acquireIsolatedProtocolStdout(
  options: IsolatedProtocolStdoutOptions = {},
): IsolatedProtocolStdout {
  if (process.platform === "win32") {
    return {
      writeOut: (s, signal, onProgress) => writeProcessStdoutAsync(s, signal, onProgress),
      close: () => {},
      restore: () => {},
    };
  }

  try {
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    const libc = dlopen(libName, {
      dup: { args: [FFIType.i32], returns: FFIType.i32 },
      dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    const protoFd = libc.symbols.dup(1);
    if (protoFd < 0) {
      libc.close();
      throw new Error("dup(1) failed");
    }
    // Set FD_CLOEXEC so child processes spawned by plugins/downstream servers never inherit protoFd.
    if (libc.symbols.fcntl(protoFd, F_SETFD, FD_CLOEXEC) < 0) {
      closeSync(protoFd);
      libc.close();
      throw new Error("fcntl(F_SETFD, FD_CLOEXEC) failed");
    }
    // Enable O_NONBLOCK so backpressure on a full 64 KiB pipe returns EAGAIN immediately instead of
    // blocking the JS event loop inside kernel `pipe_write`.
    const origFlags = libc.symbols.fcntl(protoFd, F_GETFL, 0);
    if (origFlags < 0) {
      closeSync(protoFd);
      libc.close();
      throw new Error("fcntl(F_GETFL) failed");
    }
    const nonBlockFlag = getPosixNonBlockFlag();
    let changedNonBlock = false;
    if ((origFlags & nonBlockFlag) === 0) {
      if (libc.symbols.fcntl(protoFd, F_SETFL, origFlags | nonBlockFlag) < 0) {
        closeSync(protoFd);
        libc.close();
        throw new Error("fcntl(F_SETFL, O_NONBLOCK) failed");
      }
      changedNonBlock = true;
    }
    if (libc.symbols.dup2(2, 1) < 0) {
      if (changedNonBlock) {
        libc.symbols.fcntl(protoFd, F_SETFL, origFlags);
      }
      closeSync(protoFd);
      libc.close();
      throw new Error("dup2(2, 1) failed");
    }

    let closed = false;
    const restoreFileFlags = () => {
      if (!changedNonBlock) return;
      changedNonBlock = false;
      try {
        libc.symbols.fcntl(protoFd, F_SETFL, origFlags);
      } catch {
        // ignore restore failure on exit
      }
    };
    const closePrivateResources = () => {
      try {
        closeSync(protoFd);
      } catch {
        // ignore
      }
      try {
        libc.close();
      } catch {
        // ignore
      }
    };

    return {
      writeOut: (text, signal, onProgress) => {
        if (closed) return Promise.resolve();
        return writeAllNonBlockingAsync(
          protoFd,
          text,
          signal,
          () => closed,
          options.onBrokenPipe,
          onProgress,
        );
      },
      close: () => {
        if (closed) return;
        closed = true;
        // Restore shared open file description flags (e.g. parent PTY blocking mode) while
        // deliberately NOT calling dup2(protoFd, 1) so fd 1 stays redirected to stderr through exit.
        restoreFileFlags();
        closePrivateResources();
      },
      restore: () => {
        if (closed) return;
        closed = true;
        restoreFileFlags();
        try {
          libc.symbols.dup2(protoFd, 1);
        } catch {
          // ignore restore failure on exit
        }
        closePrivateResources();
      },
    };
  } catch {
    return {
      writeOut: (s, signal, onProgress) => writeProcessStdoutAsync(s, signal, onProgress),
      close: () => {},
      restore: () => {},
    };
  }
}
