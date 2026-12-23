import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import ignore from "ignore";
import type { WorkspaceSearchResponse, WorkspaceSearchResult } from "../schema.ts";
import { WorkspaceFilesError } from "./fs-guard.ts";
import { readRegularFileSafely } from "./fs-io.ts";
import { runRipgrepSearch } from "./search-rg.ts";

const MAX_SEARCH_LIMIT = 200;
const DEFAULT_SEARCH_LIMIT = 100;
const MAX_SEARCH_QUERY_LEN = 200;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_VISITED = 20_000;
const SEARCH_TIMEOUT_MS = 3_000;
const SLICE_BUDGET_MS = 8;
const LINE_CHECK_STRIDE = 256;
const PREVIEW_MAX_CHARS = 240;

const DEFAULT_IGNORED_SEARCH_DIRS = new Set([".git", "node_modules"]);

interface SearchDirectory {
  absDir: string;
  relDir: string;
  // Undefined outside a Git tree. Nearest .gitignore takes precedence.
  rules?: { offset: number; matcher: ignore.Ignore }[];
}

function directoryRules(dir: SearchDirectory, entries: Dirent[]) {
  const inherited = dir.rules ?? (entries.some((e) => e.name === ".git") ? [] : undefined);
  if (!inherited || !entries.some((e) => e.name === ".gitignore" && e.isFile())) return inherited;
  try {
    const file = readRegularFileSafely(join(dir.absDir, ".gitignore"), MAX_SEARCH_FILE_BYTES);
    const matcher = ignore({ ignorecase: false }).add(new TextDecoder().decode(file.bytes));
    const offset = dir.relDir ? dir.relDir.length + 1 : 0;
    return [{ offset, matcher }, ...inherited];
  } catch {
    // An unreadable ignore file must not discard parent rules.
    return inherited;
  }
}

function isIgnored(rules: SearchDirectory["rules"], path: string): boolean {
  for (const { offset, matcher } of rules ?? []) {
    const result = matcher.test(path.slice(offset));
    if (result.ignored || result.unignored) return result.ignored;
  }
  return false;
}

export interface SearchWorkspaceOptions {
  query: string;
  mode: "files" | "content";
  includeHidden: boolean;
  caseSensitive: boolean;
  wholeWord?: boolean;
  regex: boolean;
  limit: number;
  preferRipgrep?: boolean;
  rgPath?: string | null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildLineMatcher(opts: SearchWorkspaceOptions): (line: string) => number {
  const q = opts.query;
  const flags = opts.caseSensitive ? "" : "i";
  if (opts.regex) {
    try {
      new RegExp(q, flags);
    } catch {
      throw new WorkspaceFilesError(400, "invalid_regex", "Invalid search regular expression");
    }
    const re = opts.wholeWord ? new RegExp(`(?<!\\w)(?:${q})(?!\\w)`, flags) : new RegExp(q, flags);
    return (line: string) => {
      const m = re.exec(line);
      return m ? m.index + 1 : 0;
    };
  }
  if (opts.wholeWord) {
    const re = new RegExp(`(?<!\\w)${escapeRegExp(q)}(?!\\w)`, flags);
    return (line: string) => {
      const m = re.exec(line);
      return m ? m.index + 1 : 0;
    };
  }
  const needle = opts.caseSensitive ? q : q.toLowerCase();
  return (line: string) => {
    const hay = opts.caseSensitive ? line : line.toLowerCase();
    const idx = hay.indexOf(needle);
    return idx >= 0 ? idx + 1 : 0;
  };
}

export async function searchWorkspace(
  rootReal: string,
  workspaceId: string,
  options: SearchWorkspaceOptions,
  signal?: AbortSignal,
): Promise<WorkspaceSearchResponse> {
  const query = options.query.trim();
  if (!query) {
    throw new WorkspaceFilesError(400, "invalid_query", "Search query is required");
  }
  if (query.length > MAX_SEARCH_QUERY_LEN) {
    throw new WorkspaceFilesError(
      400,
      "invalid_query",
      `Search query exceeds ${MAX_SEARCH_QUERY_LEN} characters`,
    );
  }
  const limit = Math.min(Math.max(1, options.limit || DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT);
  const matcher = buildLineMatcher({ ...options, query });

  const preferRg = options.preferRipgrep !== false;
  const rgPath = preferRg
    ? options.rgPath !== undefined
      ? options.rgPath
      : Bun.which("rg")
    : null;
  if (rgPath) {
    const rgRes = await runRipgrepSearch({
      rgPath,
      rootReal,
      query,
      mode: options.mode,
      includeHidden: options.includeHidden,
      caseSensitive: options.caseSensitive,
      wholeWord: options.wholeWord,
      regex: options.regex,
      limit,
      timeoutMs: SEARCH_TIMEOUT_MS,
      lineMatcher: matcher,
      signal,
    });
    if (rgRes) {
      return {
        workspaceId,
        query,
        mode: options.mode,
        results: rgRes.results,
        truncated: rgRes.truncated,
      };
    }
  }

  const results: WorkspaceSearchResult[] = [];
  let truncated = false;
  let visited = 0;
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  let sliceStart = Date.now();
  const maybeYield = async (): Promise<void> => {
    if (signal?.aborted) {
      throw new WorkspaceFilesError(503, "aborted", "Search aborted");
    }
    if (Date.now() - sliceStart >= SLICE_BUDGET_MS) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      sliceStart = Date.now();
      if (signal?.aborted) {
        throw new WorkspaceFilesError(503, "aborted", "Search aborted");
      }
    }
  };
  const queue: SearchDirectory[] = [{ absDir: rootReal, relDir: "" }];

  while (queue.length > 0 && !truncated) {
    await maybeYield();
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }
    const next = queue.shift();
    if (!next) break;

    let entries: Dirent[];
    try {
      entries = readdirSync(next.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    const rules = options.includeHidden ? undefined : directoryRules(next, entries);
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const dirent of entries) {
      await maybeYield();
      visited += 1;
      if (visited > MAX_SEARCH_VISITED || Date.now() > deadline) {
        truncated = true;
        break;
      }

      const name = String(dirent.name);
      const directory = dirent.isDirectory();
      if (!directory && !dirent.isFile()) continue;
      if (directory && name === ".git") continue;
      if (
        !options.includeHidden &&
        (name.startsWith(".") || (directory && DEFAULT_IGNORED_SEARCH_DIRS.has(name)))
      )
        continue;

      const relPath = next.relDir ? `${next.relDir}/${name}` : name;
      if (isIgnored(rules, directory ? `${relPath}/` : relPath)) continue;
      if (directory) {
        queue.push({ absDir: join(next.absDir, name), relDir: relPath, rules });
        continue;
      }
      if (options.mode === "files") {
        if (matcher(relPath) > 0) {
          results.push({ path: relPath, name });
          if (results.length >= limit) {
            truncated = true;
            break;
          }
        }
        continue;
      }

      const fullPath = join(next.absDir, name);
      let file: ReturnType<typeof readRegularFileSafely>;
      try {
        file = readRegularFileSafely(fullPath, MAX_SEARCH_FILE_BYTES);
      } catch {
        continue;
      }
      if (file.isBinary) continue;
      const text = new TextDecoder("utf-8", { fatal: false }).decode(file.bytes);
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if ((i & (LINE_CHECK_STRIDE - 1)) === 0) {
          await maybeYield();
          if (Date.now() > deadline) {
            truncated = true;
            break;
          }
        }
        const line = lines[i] ?? "";
        const col = matcher(line);
        if (col > 0) {
          results.push({
            path: relPath,
            name,
            line: i + 1,
            column: col,
            preview:
              line.length > PREVIEW_MAX_CHARS ? `${line.slice(0, PREVIEW_MAX_CHARS)}…` : line,
          });
          if (results.length >= limit) {
            truncated = true;
            break;
          }
        }
      }
      if (truncated) break;
    }
  }

  return {
    workspaceId,
    query,
    mode: options.mode,
    results,
    truncated,
  };
}
