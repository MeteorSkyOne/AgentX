import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import type { AgyMessageFile, AgyTranscriptStep } from "./tasks-parse.ts";

export interface AgyBrainFileCursor {
  transcriptPath: string;
  offset: number;
  lastStepIndex: number;
  seenMessages: Set<string>;
}

export function createAgyBrainFileCursor(): AgyBrainFileCursor {
  return {
    transcriptPath: "",
    offset: 0,
    lastStepIndex: -1,
    seenMessages: new Set<string>(),
  };
}

export function resolveAgyTranscriptPath(
  appDataDir: string,
  sessionId: string,
  cursor: AgyBrainFileCursor,
): string {
  if (cursor.transcriptPath && existsSync(cursor.transcriptPath)) {
    return cursor.transcriptPath;
  }
  const logsDir = join(appDataDir, "brain", sessionId, ".system_generated", "logs");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  if (existsSync(fullPath)) {
    cursor.transcriptPath = fullPath;
    return fullPath;
  }
  const compactPath = join(logsDir, "transcript.jsonl");
  if (existsSync(compactPath)) {
    cursor.transcriptPath = compactPath;
    return compactPath;
  }
  return "";
}

export function readLastAgyStepIndex(path: string): number {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return -1;
  }
  const lines = raw.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;
    try {
      const step = JSON.parse(trimmed) as AgyTranscriptStep;
      if (typeof step.step_index === "number") return step.step_index;
    } catch {
      // keep scanning backwards
    }
  }
  return -1;
}

export function readNewAgyTranscriptSteps(
  appDataDir: string,
  sessionId: string,
  cursor: AgyBrainFileCursor,
): AgyTranscriptStep[] {
  const path = resolveAgyTranscriptPath(appDataDir, sessionId, cursor);
  if (!path) return [];
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return [];
  }
  if (size < cursor.offset) cursor.offset = 0;
  if (size === cursor.offset) return [];

  let fd: number | undefined;
  let chunk: Buffer;
  try {
    fd = openSync(path, constants.O_RDONLY);
    const toRead = size - cursor.offset;
    const buf = Buffer.allocUnsafe(toRead);
    let readTotal = 0;
    while (readTotal < toRead) {
      const n = readSync(fd, buf, readTotal, toRead - readTotal, cursor.offset + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    chunk = readTotal === toRead ? buf : buf.subarray(0, readTotal);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  const lastNl = chunk.lastIndexOf(0x0a);
  if (lastNl < 0) return [];
  const complete = chunk.subarray(0, lastNl + 1);
  cursor.offset += complete.length;

  const steps: AgyTranscriptStep[] = [];
  for (const rawLine of complete.toString("utf8").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: AgyTranscriptStep;
    try {
      parsed = JSON.parse(trimmed) as AgyTranscriptStep;
    } catch {
      continue;
    }
    if (typeof parsed.step_index === "number") {
      if (parsed.step_index <= cursor.lastStepIndex) continue;
      cursor.lastStepIndex = parsed.step_index;
    }
    steps.push(parsed);
  }
  return steps;
}

export function listAgyMessageFiles(appDataDir: string, sessionId: string): string[] {
  const msgDir = join(appDataDir, "brain", sessionId, ".system_generated", "messages");
  try {
    return readdirSync(msgDir)
      .filter((name) => name.endsWith(".json") && name !== "read.json")
      .sort();
  } catch {
    return [];
  }
}

export function scanAgyMessageFiles(
  appDataDir: string,
  sessionId: string,
  cursor: AgyBrainFileCursor,
  onMessage: (msg: AgyMessageFile) => void,
): void {
  const msgDir = join(appDataDir, "brain", sessionId, ".system_generated", "messages");
  for (const name of listAgyMessageFiles(appDataDir, sessionId)) {
    if (cursor.seenMessages.has(name)) continue;
    let raw: string;
    try {
      raw = readFileSync(join(msgDir, name), "utf8");
    } catch {
      continue;
    }
    if (!raw.trim()) continue;
    let parsed: AgyMessageFile;
    try {
      parsed = JSON.parse(raw) as AgyMessageFile;
    } catch {
      // File might still be mid-write; retry next poll.
      continue;
    }
    cursor.seenMessages.add(name);
    onMessage(parsed);
  }
}
