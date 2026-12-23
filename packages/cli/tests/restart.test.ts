import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESTART_EXIT_CODE } from "../src/cli.ts";
import { restartProcess, runMain } from "../src/index.ts";

test("the Windows launch path preserves arguments and creates an independent process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentx spawn 测试 "));
  try {
    const file = join(dir, "record.js");
    const output = join(dir, "record.json");
    const args = ["start", "--data-dir", dir, "--db", "./test $HOME & file.db"];
    writeFileSync(
      file,
      `
      import {readFileSync, renameSync, writeFileSync} from "node:fs";
      const [output, ...args] = process.argv.slice(2);
      const group = process.platform === "linux"
        ? Number(readFileSync("/proc/self/stat","utf8").split(") ")[1].split(" ")[2])
        : undefined;
      writeFileSync(output + ".part", JSON.stringify({pid:process.pid,cwd:process.cwd(),args,group}));
      renameSync(output + ".part", output);
    `,
    );
    const pid = restartProcess(process.execPath, [file, output, ...args], "win32");
    const until = Date.now() + 5000;
    while (!existsSync(output) && Date.now() < until) await Bun.sleep(15);
    const record = JSON.parse(readFileSync(output, "utf8"));
    expect(record).toMatchObject({ pid, cwd: process.cwd(), args });
    // On Linux detached creates a new process group. The release gate also checks
    // that the actual Windows server survives the original process exiting.
    if (process.platform === "linux") expect(record.group).toBe(pid);
    expect(() => restartProcess(join(dir, "absent"), ["start"], "linux")).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("help, MCP and ordinary exits do not restart", async () => {
  const output: string[] = [];
  const io = {
    writeOut: (text: string) => {
      output.push(text);
    },
    writeErr: (text: string) => {
      output.push(text);
    },
  };
  const unexpected = () => {
    throw new Error("unexpected restart");
  };
  expect(await runMain(["--version"], io, unexpected)).toBe(0);
  expect(await runMain(["mcp", "--help"], io, unexpected)).toBe(0);
  expect(output.join("")).toContain("Usage: agentx mcp");
  expect(await runMain(["unknown"], io, unexpected)).toBe(2);
  const invalid = mkdtempSync(join(tmpdir(), "agentx-db-directory-"));
  try {
    expect(await runMain(["start", "--db", invalid, "--data-dir", invalid], io, unexpected)).toBe(
      1,
    );
    expect(output.join("")).toContain("AgentX start failed");
  } finally {
    rmSync(invalid, { recursive: true, force: true });
  }
  expect(
    await runMain(
      ["start", "--db", ":memory:"],
      { ...io, signal: AbortSignal.abort() },
      unexpected,
    ),
  ).toBe(0);
});

for (const mode of ["start", "dev"]) {
  test(mode === "dev"
    ? "dev propagates a failed executable restart"
    : "start hands off once after shutdown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx restart 测试 "));
    const args = [
      mode,
      ...(mode === "dev" ? ["--no-watch"] : []),
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--data-dir",
      dir,
      "--db",
      join(dir, "override.db"),
    ];
    const abort = new AbortController();
    let output = "";
    const ready = Promise.withResolvers<string>();
    const launches: string[][] = [];
    const result = runMain(
      args,
      {
        signal: abort.signal,
        writeOut: (text) => {
          output += text;
          const url = text.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
          if (url) ready.resolve(url);
        },
        writeErr: (text) => {
          output += text;
        },
      },
      (executable, params) => {
        launches.push([executable, ...params]);
        if (mode === "dev") throw new Error("cannot launch executable");
        return 123;
      },
    );
    try {
      const url = await Promise.race([
        ready.promise,
        result.then(() => {
          throw new Error("AgentX did not start");
        }),
      ]);
      const setupToken = output.match(/setup token: (\S+)/)?.[1];
      const setup = await fetch(`${url}/api/core/auth/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          setupToken,
          username: "admin",
          displayName: "Admin",
          password: "test-password",
        }),
      });
      expect(setup.ok).toBe(true);
      const { token, org } = await setup.json();
      const response = await fetch(
        `${url}/api/plugins/system-ops/orgs/${org.id}/server-settings/restart`,
        { method: "POST", headers: { authorization: `Bearer ${token}` } },
      );
      expect(await response.json()).toEqual({ restarting: true });
      expect(await result).toBe(mode === "dev" ? RESTART_EXIT_CODE : 0);
      expect(launches).toHaveLength(1);
      expect(launches[0]?.[0]).toBe(process.execPath);
      expect(launches[0]?.slice(-args.length)).toEqual(args);
      expect(output).toContain(
        mode === "dev" ? "restart failed: cannot launch executable" : "restarted with PID 123",
      );
    } finally {
      abort.abort();
      await result;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
}
