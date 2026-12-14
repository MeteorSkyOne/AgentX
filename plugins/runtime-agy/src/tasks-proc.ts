import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface ChildProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  args: string;
}

function parseProcStatStatePpidAndPgid(
  stat: string,
): { state: string; ppid: number; pgid: number } | null {
  // Format: pid (comm) state ppid pgrp ... — comm may contain spaces or ')'.
  const closeParen = stat.lastIndexOf(")");
  if (closeParen < 0 || closeParen + 2 >= stat.length) return null;
  const fields = stat
    .slice(closeParen + 2)
    .trim()
    .split(/\s+/);
  if (fields.length < 3) return null;
  const state = fields[0] ?? "";
  const ppid = Number.parseInt(fields[1] ?? "", 10);
  const pgid = Number.parseInt(fields[2] ?? "", 10);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgid)) return null;
  return { state, ppid, pgid };
}

function listAllUnixProcesses(): ChildProcInfo[] {
  if (existsSync("/proc")) {
    const out: ChildProcInfo[] = [];
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch {
      return out;
    }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number.parseInt(name, 10);
      if (pid <= 1) continue;
      let statRaw: string;
      try {
        statRaw = readFileSync(join("/proc", name, "stat"), "utf8");
      } catch {
        continue;
      }
      const parsed = parseProcStatStatePpidAndPgid(statRaw);
      if (!parsed || parsed.state === "Z" || parsed.state === "X" || parsed.state === "x") {
        continue;
      }
      let cmdRaw: Buffer;
      try {
        cmdRaw = readFileSync(join("/proc", name, "cmdline"));
      } catch {
        continue;
      }
      if (cmdRaw.length === 0) continue;
      let end = cmdRaw.length;
      while (end > 0 && cmdRaw[end - 1] === 0) end -= 1;
      const args = cmdRaw.subarray(0, end).toString("utf8").replaceAll("\0", " ").trim();
      if (!args) continue;
      out.push({ pid, ppid: parsed.ppid, pgid: parsed.pgid, args });
    }
    return out;
  }

  // Fallback for non-Linux Unix systems (e.g. macOS).
  const res = Bun.spawnSync(["ps", "-eo", "pid=,ppid=,pgid=,args="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  if (res.exitCode !== 0) return [];
  const out: ChildProcInfo[] = [];
  for (const line of res.stdout.toString("utf8").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1] ?? "", 10);
    const ppid = Number.parseInt(match[2] ?? "", 10);
    const pgid = Number.parseInt(match[3] ?? "", 10);
    const args = (match[4] ?? "").trim();
    if (pid <= 1 || !args) continue;
    out.push({ pid, ppid, pgid, args });
  }
  return out;
}

function listDescendantProcesses(rootPid: number): {
  descendants: ChildProcInfo[];
  rootPgid: number;
} {
  const all = listAllUnixProcesses();
  let rootPgid = 0;
  const byPpid = new Map<number, ChildProcInfo[]>();
  for (const p of all) {
    if (p.pid === rootPid) {
      rootPgid = p.pgid;
      continue;
    }
    const list = byPpid.get(p.ppid);
    if (list) list.push(p);
    else byPpid.set(p.ppid, [p]);
  }

  const descendants: ChildProcInfo[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const curr = queue.shift();
    if (curr === undefined) break;
    for (const child of byPpid.get(curr) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      descendants.push(child);
      queue.push(child.pid);
    }
  }
  return { descendants, rootPgid };
}

function matchesShellCommand(procArgs: string, cmdLine: string): boolean {
  if (!procArgs || !cmdLine) return false;
  if (
    procArgs === cmdLine ||
    procArgs.endsWith(` ${cmdLine}`) ||
    procArgs.endsWith(`\0${cmdLine}`)
  ) {
    return true;
  }
  return procArgs.includes(cmdLine);
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (existsSync("/proc")) {
    try {
      const stat = readFileSync(join("/proc", String(pid), "stat"), "utf8");
      const parsed = parseProcStatStatePpidAndPgid(stat);
      return Boolean(
        parsed && parsed.state !== "Z" && parsed.state !== "X" && parsed.state !== "x",
      );
    } catch {
      return false;
    }
  }
  return true;
}

function signalChildGroupOrPid(child: ChildProcInfo, rootPgid: number, sig: NodeJS.Signals): void {
  try {
    // Only signal the negative process group when the child is its own group leader
    // (pid === pgid) and distinct from agy's own process group.
    if (child.pgid > 1 && child.pgid === child.pid && child.pgid !== rootPgid) {
      process.kill(-child.pgid, sig);
      return;
    }
    process.kill(child.pid, sig);
  } catch {
    // Process already exited.
  }
}

/**
 * Terminates a background shell command spawned by `agy acp` (matched strictly among
 * descendants of `agyPid` so sibling MCP servers and unrelated processes stay untouched).
 * Returns `true` if matching descendant process(es) were signaled, `false` if already gone.
 */
export async function stopAgyShellTaskProcess(
  agyPid: number,
  cmdLine: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const trimmed = cmdLine.trim();
  if (process.platform === "win32" || agyPid <= 0 || !trimmed) return false;

  const { descendants, rootPgid } = listDescendantProcesses(agyPid);
  const targets = descendants.filter(
    (c) => c.pid > 1 && c.pid !== agyPid && matchesShellCommand(c.args, trimmed),
  );
  if (targets.length === 0) return false;

  for (const target of targets) {
    signalChildGroupOrPid(target, rootPgid, "SIGTERM");
  }

  const deadline = Date.now() + 300;
  while (Date.now() < deadline && !signal?.aborted) {
    if (!targets.some((t) => isProcessAlive(t.pid))) return true;
    await Bun.sleep(20);
  }

  for (const target of targets) {
    if (isProcessAlive(target.pid)) {
      signalChildGroupOrPid(target, rootPgid, "SIGKILL");
    }
  }
  return true;
}
