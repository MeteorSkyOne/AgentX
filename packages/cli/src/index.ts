import type { CliIO } from "./cli.ts";

export function restartProcess(
  executable: string,
  args: string[],
  platform = process.platform,
): number {
  const command = [executable, ...args];
  if (platform !== "win32" && process.execve) {
    // Retain the PID, terminal and supervisor relationship after the kernel has drained.
    process.execve(executable, command, process.env);
  }

  // On Windows unref alone leaves the child in Bun's kill-on-exit job. A detached
  // replacement has no console, but it can still inherit redirected streams.
  const windows = platform === "win32";
  const next = Bun.spawn(command, {
    detached: windows,
    stdin: windows && process.stdin.isTTY ? "ignore" : "inherit",
    stdout: windows && process.stdout.isTTY ? "ignore" : "inherit",
    stderr: windows && process.stderr.isTTY ? "ignore" : "inherit",
  });
  next.unref();
  return next.pid;
}

export async function runMain(
  argv: string[],
  io: CliIO = {},
  restart = restartProcess,
): Promise<number> {
  if (argv[0] === "mcp") {
    return (await import("./mcp-cmd.ts")).runMcpCommand(argv.slice(1), {
      ...io,
      keepStdoutIsolated: !io.writeOut,
    });
  }

  // Capture the installed path before self-update renames the running image to .old.
  // Only a source invocation needs the Bun entry script. A binary has a virtual argv[1].
  const executable = process.execPath;
  const entry = Bun.argv[1];
  const args = Bun.argv[0] === executable && entry ? [...process.execArgv, entry, ...argv] : argv;
  const { runCli, RESTART_EXIT_CODE } = await import("./cli.ts");
  const code = await runCli(argv, io);
  if (code !== RESTART_EXIT_CODE || (argv[0] !== "start" && argv[0] !== "dev")) return code;

  try {
    const pid = restart(executable, args);
    const out = io.writeOut ?? ((text: string) => process.stdout.write(text));
    out(`AgentX restarted with PID ${pid}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const err = io.writeErr ?? ((text: string) => process.stderr.write(text));
    err(`AgentX restart failed: ${message}\n`);
    return RESTART_EXIT_CODE;
  }
}

if (import.meta.main) {
  const code = await runMain(Bun.argv.slice(2));
  if (code !== 0) process.exit(code);
}
