const argv = Bun.argv.slice(2);
const exitCode =
  argv[0] === "mcp"
    ? await (await import("./mcp-cmd.ts")).runMcpCommand(argv.slice(1), {
        keepStdoutIsolated: true,
      })
    : await (await import("./cli.ts")).runCli(argv);
if (exitCode !== 0) {
  process.exit(exitCode);
}

export {};
