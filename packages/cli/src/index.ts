import { runCli } from "./cli.ts";

const exitCode = await runCli(Bun.argv.slice(2));
if (exitCode !== 0) {
  process.exit(exitCode);
}
