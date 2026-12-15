import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import type { CliIO } from "./cli.ts";

const RESET_ADMIN_USAGE =
  "usage: agentx auth reset-admin [--db <path>] [--data-dir <dir>] --username <name> --password-stdin\n";

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

export async function runAuthCommand(args: string[], io: CliIO = {}): Promise<number> {
  const writeOut = io.writeOut ?? ((s: string) => process.stdout.write(s));
  const writeErr = io.writeErr ?? ((s: string) => process.stderr.write(s));

  const sub = args[0];
  if (sub === "--help" || sub === "-h" || sub === "help") {
    writeOut(RESET_ADMIN_USAGE);
    return 0;
  }
  if (sub !== "reset-admin") {
    writeErr(RESET_ADMIN_USAGE);
    return 2;
  }

  let dataDir = process.env.AGENTX_DATA_DIR ?? join(homedir(), ".agentx-v2");
  let dbPath = process.env.AGENTX_DB_PATH ?? "";
  let username = "";
  let passwordStdin = false;

  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? "";
    if (a === "--username" && rest[i + 1] !== undefined) {
      username = rest[++i] ?? "";
    } else if (a.startsWith("--username=")) {
      username = a.slice("--username=".length);
    } else if (a === "--password-stdin") {
      passwordStdin = true;
    } else if (a === "--db" && rest[i + 1] !== undefined) {
      dbPath = rest[++i] ?? dbPath;
    } else if (a === "--data-dir" && rest[i + 1] !== undefined) {
      dataDir = rest[++i] ?? dataDir;
    } else if (a === "--help" || a === "-h") {
      writeOut(RESET_ADMIN_USAGE);
      return 0;
    } else {
      writeErr(`Unknown auth reset-admin option: ${a}\n`);
      writeErr(RESET_ADMIN_USAGE);
      return 2;
    }
  }

  if (!username.trim() || !passwordStdin) {
    writeErr(RESET_ADMIN_USAGE);
    return 2;
  }

  if (!dbPath) dbPath = join(dataDir, "agentx.db");

  let rawPassword: string;
  try {
    rawPassword = await readStreamText(io.input ?? Bun.stdin.stream());
  } catch (err) {
    writeErr(`read password: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const password = rawPassword.replace(/\n$/, "").replace(/\r$/, "");

  if (dbPath !== ":memory:" && !existsSync(dbPath)) {
    writeErr("no admin user exists; run initial setup in the web UI\n");
    return 1;
  }

  const kernel = createKernel({ dbPath, dataDir });
  try {
    const user = await kernel.auth.resetAdminCredentials(username, password);
    writeOut(`admin credentials reset for ${user.username}\n`);
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("No admin user found")) {
      writeErr("no admin user exists; run initial setup in the web UI\n");
    } else {
      writeErr(`reset admin: ${msg}\n`);
    }
    return 1;
  } finally {
    await kernel.shutdown();
  }
}
