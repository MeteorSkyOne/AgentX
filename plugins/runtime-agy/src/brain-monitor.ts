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
import {
  type BackgroundTask,
  isSafeBackgroundTaskId,
  type ManagedProcess,
} from "@agentx/plugin-sdk";
import { AgyTaskRegistry } from "./tasks.ts";
import type { AgyMessageFile, AgyTranscriptStep } from "./tasks-parse.ts";

const BRAIN_MONITOR_KEY = "agy.brainMonitor";
const DEFAULT_BRAIN_POLL_INTERVAL_MS = 250;

export interface AgyBrainMonitorOptions {
  sessionKey: string;
  agentId: string;
  appDataDir: string;
  pollIntervalMs?: number;
  onTouch?: () => void;
  report: (sessionKey: string, tasks: BackgroundTask[]) => void;
}

/**
 * Polls Antigravity's per-session brain directory (`transcript_full.jsonl`, `messages/*.json`,
 * and `steps/<N>/output.txt`) for one pooled `agy acp` process to report accurate live tasks.
 */
export class AgyBrainMonitor {
  readonly registry: AgyTaskRegistry;
  private readonly appDataDir: string;
  private readonly onTouch?: () => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sessionId = "";
  private transcriptPath = "";
  private offset = 0;
  private lastStepIndex = -1;
  private seenMessages = new Set<string>();
  private disposed = false;

  constructor(options: AgyBrainMonitorOptions) {
    this.appDataDir = options.appDataDir;
    this.onTouch = options.onTouch;
    this.registry = new AgyTaskRegistry({
      sessionKey: options.sessionKey,
      agentId: options.agentId,
      appDataDir: options.appDataDir,
      report: options.report,
    });
    const interval = options.pollIntervalMs ?? DEFAULT_BRAIN_POLL_INTERVAL_MS;
    if (interval > 0) {
      this.timer = setInterval(() => this.pollNow(), interval);
      this.timer.unref?.();
    }
  }

  activateSession(sessionId: string, resumed: boolean): void {
    const sid = sessionId.trim();
    if (!sid || this.disposed) return;
    if (this.sessionId === sid) return;
    if (this.sessionId) {
      this.registry.closeSession();
    }
    this.sessionId = sid;
    this.transcriptPath = "";
    this.offset = 0;
    this.lastStepIndex = -1;
    this.seenMessages = new Set();

    if (resumed && this.appDataDir && isSafeBackgroundTaskId(sid)) {
      const path = this.resolveTranscriptPath();
      if (path) {
        try {
          const st = statSync(path);
          this.offset = st.size;
          this.lastStepIndex = readLastStepIndex(path);
        } catch {
          // ignore unreadable transcript
        }
      }
      for (const name of this.listMessageFiles()) {
        this.seenMessages.add(name);
      }
    }
    this.registry.setSession(sid);
  }

  closeSession(): void {
    this.sessionId = "";
    this.transcriptPath = "";
    this.offset = 0;
    this.lastStepIndex = -1;
    this.seenMessages.clear();
    this.registry.closeSession();
  }

  pollNow(): void {
    if (this.disposed || !this.sessionId || !this.appDataDir) return;
    if (!isSafeBackgroundTaskId(this.sessionId)) return;

    this.registry.runBatch(() => {
      for (const step of this.readNewSteps()) {
        this.registry.observeStep(step);
      }
      this.scanMessageFiles();
      this.registry.reconcileStepOutputs();
    });
    if (this.registry.hasRunning()) {
      this.onTouch?.();
    }
  }

  processExited(): void {
    this.stopTimer();
    this.registry.processExited();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private resolveTranscriptPath(): string {
    if (this.transcriptPath && existsSync(this.transcriptPath)) {
      return this.transcriptPath;
    }
    const logsDir = join(this.appDataDir, "brain", this.sessionId, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    if (existsSync(fullPath)) {
      this.transcriptPath = fullPath;
      return fullPath;
    }
    const compactPath = join(logsDir, "transcript.jsonl");
    if (existsSync(compactPath)) {
      this.transcriptPath = compactPath;
      return compactPath;
    }
    return "";
  }

  private readNewSteps(): AgyTranscriptStep[] {
    const path = this.resolveTranscriptPath();
    if (!path) return [];
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return [];
    }
    if (size < this.offset) this.offset = 0;
    if (size === this.offset) return [];

    let fd: number | undefined;
    let chunk: Buffer;
    try {
      fd = openSync(path, constants.O_RDONLY);
      const toRead = size - this.offset;
      const buf = Buffer.allocUnsafe(toRead);
      let readTotal = 0;
      while (readTotal < toRead) {
        const n = readSync(fd, buf, readTotal, toRead - readTotal, this.offset + readTotal);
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
    this.offset += complete.length;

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
        if (parsed.step_index <= this.lastStepIndex) continue;
        this.lastStepIndex = parsed.step_index;
      }
      steps.push(parsed);
    }
    return steps;
  }

  private listMessageFiles(): string[] {
    const msgDir = join(this.appDataDir, "brain", this.sessionId, ".system_generated", "messages");
    try {
      return readdirSync(msgDir)
        .filter((name) => name.endsWith(".json") && name !== "read.json")
        .sort();
    } catch {
      return [];
    }
  }

  private scanMessageFiles(): void {
    const msgDir = join(this.appDataDir, "brain", this.sessionId, ".system_generated", "messages");
    for (const name of this.listMessageFiles()) {
      if (this.seenMessages.has(name)) continue;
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
      this.seenMessages.add(name);
      this.registry.observeMessageFile(parsed);
    }
  }
}

function readLastStepIndex(path: string): number {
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

export function getExistingAgyBrainMonitor(managed: ManagedProcess): AgyBrainMonitor | undefined {
  return managed.userData.get(BRAIN_MONITOR_KEY) as AgyBrainMonitor | undefined;
}

export function getOrAttachAgyBrainMonitor(
  managed: ManagedProcess,
  options: AgyBrainMonitorOptions,
): { monitor: AgyBrainMonitor; attached: boolean } {
  const existing = getExistingAgyBrainMonitor(managed);
  if (existing) return { monitor: existing, attached: false };
  const monitor = new AgyBrainMonitor(options);
  managed.userData.set(BRAIN_MONITOR_KEY, monitor);
  return { monitor, attached: true };
}
