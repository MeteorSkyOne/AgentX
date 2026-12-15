import { basename } from "node:path";
import type { WorkspaceSearchResult } from "../schema.ts";
import { WorkspaceFilesError } from "./fs-guard.ts";

const PREVIEW_MAX_CHARS = 240;

interface RgMatchLine {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
    submatches?: Array<{ start?: number }>;
  };
}

function normalizeRgPath(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  return cleaned === "." ? "" : cleaned;
}

function computeRgColumn(lineText: string, byteStart: number | undefined): number {
  if (typeof byteStart !== "number" || byteStart <= 0) return 1;
  const buf = Buffer.from(lineText, "utf8");
  const clamped = Math.min(byteStart, buf.byteLength);
  return Array.from(buf.subarray(0, clamped).toString("utf8")).length + 1;
}

function formatPreview(rawLine: string): string {
  const line = rawLine.replace(/\r?\n$/, "");
  const chars = Array.from(line);
  return chars.length > PREVIEW_MAX_CHARS ? `${chars.slice(0, PREVIEW_MAX_CHARS).join("")}…` : line;
}

export async function runRipgrepSearch(options: {
  rgPath: string;
  rootReal: string;
  query: string;
  mode: "files" | "content";
  includeHidden: boolean;
  caseSensitive: boolean;
  wholeWord?: boolean;
  regex: boolean;
  limit: number;
  timeoutMs: number;
  lineMatcher: (line: string) => number;
  signal?: AbortSignal;
}): Promise<{ results: WorkspaceSearchResult[]; truncated: boolean } | null> {
  if (options.signal?.aborted) {
    throw new WorkspaceFilesError(503, "aborted", "Search aborted");
  }

  const args =
    options.mode === "files"
      ? [
          "--files",
          "--color",
          "never",
          "--no-messages",
          ...(options.includeHidden ? ["--hidden", "--no-ignore-vcs", "--glob", "!.git"] : []),
        ]
      : [
          "--json",
          "--line-number",
          "--column",
          "--color",
          "never",
          "--no-messages",
          options.caseSensitive ? "--case-sensitive" : "--ignore-case",
          ...(options.regex ? [] : ["--fixed-strings"]),
          ...(options.wholeWord ? ["--word-regexp"] : []),
          ...(options.includeHidden ? ["--hidden", "--no-ignore-vcs", "--glob", "!.git"] : []),
          "--",
          options.query,
          ".",
        ];

  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([options.rgPath, ...args], {
      cwd: options.rootReal,
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
    });
  } catch {
    return null;
  }

  let aborted = false;
  let timedOut = false;
  let limitReached = false;
  let resolveSignalStop: (() => void) | null = null;
  const signalStopPromise = new Promise<"stopped">((resolve) => {
    resolveSignalStop = () => resolve("stopped");
  });

  const killProc = () => {
    try {
      if (process.platform !== "win32" && proc.pid > 0) {
        process.kill(-proc.pid, "SIGKILL");
      }
    } catch {
      // ignore group kill errors
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  };

  const onAbort = () => {
    aborted = true;
    killProc();
    resolveSignalStop?.();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    killProc();
    resolveSignalStop?.();
  }, options.timeoutMs);
  timer.unref?.();

  try {
    const results: WorkspaceSearchResult[] = [];
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let buffer = "";

    const handleLine = (line: string): boolean => {
      if (!line) return false;
      if (options.mode === "files") {
        const relPath = normalizeRgPath(line);
        if (!relPath) return false;
        if (options.lineMatcher(relPath) > 0) {
          results.push({ path: relPath, name: basename(relPath) });
        }
        return false;
      }

      let parsed: RgMatchLine;
      try {
        parsed = JSON.parse(line) as RgMatchLine;
      } catch {
        return false;
      }
      if (parsed.type !== "match" || !parsed.data) return false;
      const relPath = normalizeRgPath(parsed.data.path?.text ?? "");
      if (!relPath) return false;
      const rawText = parsed.data.lines?.text ?? "";
      const lineNo = parsed.data.line_number ?? 1;
      const col = computeRgColumn(rawText, parsed.data.submatches?.[0]?.start);
      results.push({
        path: relPath,
        name: basename(relPath),
        line: lineNo,
        column: col,
        preview: formatPreview(rawText),
      });
      if (results.length >= options.limit) {
        limitReached = true;
        killProc();
        return true;
      }
      return false;
    };

    try {
      while (true) {
        const readOrStop = await Promise.race([
          reader.read().then((res) => ({ kind: "chunk" as const, res })),
          signalStopPromise.then(() => ({ kind: "stopped" as const })),
        ]);
        if (readOrStop.kind === "stopped") break;
        const { done, value } = readOrStop.res;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx = buffer.indexOf("\n");
        while (nlIdx >= 0) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
          buffer = buffer.slice(nlIdx + 1);
          if (handleLine(line)) break;
          nlIdx = buffer.indexOf("\n");
        }
        if (limitReached || aborted || timedOut) break;
      }
      if (!limitReached && !aborted && !timedOut && buffer.length > 0) {
        handleLine(buffer.replace(/\r$/, ""));
      }
    } finally {
      void reader.cancel().catch(() => {});
    }

    if (aborted || options.signal?.aborted) {
      void proc.stderr.cancel().catch(() => {});
      throw new WorkspaceFilesError(503, "aborted", "Search aborted");
    }

    if (timedOut) {
      void proc.stderr.cancel().catch(() => {});
      return { results, truncated: true };
    }

    const stderrTextPromise = new Response(proc.stderr).text().catch(() => "");
    const exitCode = await proc.exited;
    const stderrText = await stderrTextPromise;

    if (aborted || options.signal?.aborted) {
      throw new WorkspaceFilesError(503, "aborted", "Search aborted");
    }

    if (options.mode === "files") {
      results.sort((a, b) => a.path.localeCompare(b.path));
      if (results.length > options.limit) {
        return { results: results.slice(0, options.limit), truncated: true };
      }
      if (timedOut) {
        return { results, truncated: true };
      }
      if (exitCode === 0 || exitCode === 1) {
        return { results, truncated: false };
      }
      return null;
    }

    if (limitReached || timedOut || exitCode === 0 || exitCode === 1) {
      return { results, truncated: limitReached || timedOut };
    }

    if (options.regex && stderrText.trim()) {
      throw new WorkspaceFilesError(400, "invalid_regex", "Invalid search regular expression");
    }
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
