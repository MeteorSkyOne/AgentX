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

function writeAllSync(fd: number, text: string): void {
  const buf = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buf.length) {
    try {
      const written = writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) break;
      offset += written;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EINTR" || code === "EAGAIN") continue;
      throw err;
    }
  }
}

/**
 * Duplicates POSIX fd 1 (`stdout`) onto a private `FD_CLOEXEC` descriptor for exclusive
 * JSON-RPC 2.0 protocol frames, then redirects fd 1 -> fd 2 (`stderr`).
 * This guarantees even `import { log, dir, table } from "node:console"` or native writes
 * to fd 1 are routed to stderr and can NEVER corrupt the MCP stdio NDJSON stream.
 */
export function acquireIsolatedProtocolStdout(): {
  writeOut: (text: string) => void;
  restore: () => void;
} {
  if (process.platform === "win32") {
    return {
      writeOut: (s) => {
        process.stdout.write(s);
      },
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
    // Set FD_CLOEXEC (F_SETFD=2, FD_CLOEXEC=1 on both Linux and macOS) so child processes
    // spawned by plugins/downstream servers never inherit our private JSON-RPC stdout fd.
    libc.symbols.fcntl(protoFd, 2, 1);
    if (libc.symbols.dup2(2, 1) < 0) {
      closeSync(protoFd);
      libc.close();
      throw new Error("dup2(2, 1) failed");
    }

    let restored = false;
    return {
      writeOut: (text: string) => {
        if (restored) {
          process.stdout.write(text);
          return;
        }
        writeAllSync(protoFd, text);
      },
      restore: () => {
        if (restored) return;
        restored = true;
        try {
          libc.symbols.dup2(protoFd, 1);
        } catch {
          // ignore restore failure on exit
        }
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
      },
    };
  } catch {
    return {
      writeOut: (s) => {
        process.stdout.write(s);
      },
      restore: () => {},
    };
  }
}
