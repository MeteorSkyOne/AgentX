"""Check scheduling, isolation, exit codes and report validation without launching browsers."""

import asyncio
import contextlib
import io
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import verify
from runner import select_cases
from test_feature_gate import ASSERT, FILE, MARK, SERVICE_FILE, lcov


class VerificationTest(unittest.TestCase):
    def setUp(self):
        self.output = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.build = self.output / "verify-test"
        self.build.mkdir()

    @patch("verify.shutil.which", return_value="taskset")
    def test_cpu_sets_fit_host_and_only_sequential_stages_share_cores(self, _):
        jobs, pins = verify.resources([7])
        self.assertEqual(set(jobs.values()), {1})
        self.assertEqual(pins, {})
        self.assertEqual(verify.resources(list(range(16)))[0], {"check": 4, "chromium": 5, "webkit": 1})
        self.assertEqual(verify.resources(list(range(32)))[0]["check"], 8)
        self.assertEqual(verify.resources(list(range(48)))[0], {"check": 10, "chromium": 16, "webkit": 4})
        self.assertEqual(verify.resources(list(range(128)))[0]["chromium"], 20)
        cpus = list(range(3, 123, 2))
        jobs, pins = verify.resources(cpus)
        self.assertEqual(jobs, {"check": 10, "chromium": 20, "webkit": 4})
        self.assertEqual(set(pins["build"]) - set(pins["chromium"]), set())
        concurrent = pins["check"] + pins["chromium"] + pins["webkit"]
        self.assertCountEqual(concurrent, cpus)

    def test_bun_runner_prioritizes_large_suites_and_respects_job_limits(self):
        tests = self.output / "packages/cli/tests"
        tests.mkdir(parents=True)
        for name, size in [("a", 1), ("b", 3), ("c", 2)]:
            (tests / f"{name}.test.ts").write_text(
                'import { test } from "bun:test"; import { appendFileSync } from "node:fs";\n'
                f'test("{name}", () => appendFileSync("order", "{name}"));\n//' + "x" * size
            )
        script = Path(__file__).resolve().parents[1] / "run-tests.ts"
        env = {**os.environ, "AGENTX_TEST_JOBS": "2"}
        env.pop("AGENTX_COVERAGE_DIR", None)

        def run(*args, prefix=()):
            return subprocess.check_output(
                [*prefix, "bun", script, *args], cwd=self.output, env=env, text=True, timeout=15
            )

        result = run("--jobs", "1")
        self.assertIn("jobs=1", result)
        self.assertIn("3 pass, 0 skip, 0 fail across 3 file(s)", result)
        self.assertEqual((self.output / "order").read_text(), "bca")
        # Count skipped optional integrations separately across the three CLI batches.
        for path in tests.glob("*.test.ts"):
            with path.open("a") as file:
                file.write('\ntest.skip("missing external CLI", () => {});\n')
        parallel = run()
        self.assertIn("jobs=2", parallel)
        self.assertIn("packages/cli: 3 pass, 3 skip, 0 fail across 3 file(s)", parallel)
        self.assertIn("workspace package(s) passed: 3 pass, 3 skip, 0 fail", parallel)
        if hasattr(os, "sched_getaffinity") and shutil.which("taskset"):
            del env["AGENTX_TEST_JOBS"]
            cpu = min(os.sched_getaffinity(0))
            self.assertIn("jobs=1", run(prefix=("taskset", "-c", str(cpu))))

    def test_build_overlaps_check_and_both_browsers_use_the_fresh_binary(self):
        started = set()
        binary = self.build / "agentx"
        checking = asyncio.Event()
        browsers = asyncio.Event()

        async def record(output, name, cmd, cpus=(), **env):
            started.add(name)
            if name == "build":
                self.assertEqual(cmd[-2:], ["--test-dir", self.build.name])
                await checking.wait()
                binary.touch(mode=0o700)
            if name == "check":
                self.assertEqual(env["AGENTX_TEST_JOBS"], "3")
                self.assertEqual(env["AGENTX_COVERAGE_DIR"], str(output / "coverage"))
                shared = Path(env["AGENTX_VERIFY_BINARY"])
                self.assertFalse(shared.exists())
                checking.set()
                await browsers.wait()
                self.assertTrue(shared.samefile(binary))
            if name in ("chromium", "webkit"):
                self.assertTrue(binary.exists())
                self.assertEqual(env["AGENTX_E2E_JOBS"], "2" if name == "chromium" else "1")
                self.assertEqual(env["AGENTX_E2E_BINARY"], str(binary))
                self.assertIn("--record-lines", cmd)
                self.assertIn(output / "reports", cmd)
                if {"chromium", "webkit"} <= started:
                    browsers.set()
                await browsers.wait()

        limits = {"AGENTX_TEST_JOBS": "3", "AGENTX_E2E_JOBS": "2", "AGENTX_WEBKIT_JOBS": "1"}
        with patch("verify.stage", record), patch.dict(os.environ, limits):
            asyncio.run(asyncio.wait_for(verify.pipeline(self.output, self.build), 3))
        self.assertEqual(started, {"check", "catalogue", "build", "chromium", "webkit"})

    def test_bun_batches_isolate_and_clean_same_named_mock_files(self):
        tests = self.output / "packages/cli/tests"
        tests.mkdir(parents=True)
        for name in ("one", "two"):
            (tests / f"{name}.test.ts").write_text("""
                import { test } from "bun:test";
                import { writeFileSync, appendFileSync } from "node:fs";
                import { tmpdir } from "node:os";
                import { join } from "node:path";
                test("mock", () => {
                  writeFileSync(join(tmpdir(), "mock-pi-r1.ts"), "mock", { flag: "wx" });
                  appendFileSync("dirs", tmpdir() + "\\n");
                });
            """)
        env = {**os.environ, "TMPDIR": str(self.output)}
        env.pop("AGENTX_COVERAGE_DIR", None)
        subprocess.run(
            ["bun", Path(__file__).resolve().parents[1] / "run-tests.ts", "--jobs", "2"],
            cwd=self.output, env=env, capture_output=True, check=True, timeout=15,
        )
        dirs = (self.output / "dirs").read_text().splitlines()
        self.assertEqual(len(set(dirs)), 2)
        self.assertTrue(all(not Path(path).exists() for path in dirs))

    def test_all_in_flight_bun_failures_are_reported_without_retries(self):
        tests = self.output / "packages/cli/tests"
        tests.mkdir(parents=True)
        for name in ("one", "two"):
            (tests / f"{name}.test.ts").write_text(
                'import { test } from "bun:test"; import { appendFileSync } from "node:fs";\n'
                f'test("{name}", () => {{ appendFileSync("attempts", "{name}\\n"); '
                f'throw new Error("failure-{name}"); }});'
            )
        env = os.environ.copy()
        env.pop("AGENTX_COVERAGE_DIR", None)
        run = subprocess.run(
            ["bun", Path(__file__).resolve().parents[1] / "run-tests.ts", "--jobs", "2"],
            cwd=self.output, env=env, text=True, capture_output=True, timeout=15,
        )
        self.assertNotEqual(run.returncode, 0)
        self.assertCountEqual((self.output / "attempts").read_text().splitlines(), ["one", "two"])
        for name in ("one", "two"):
            self.assertIn(f"failure-{name}", run.stderr)
            self.assertIn(f"Files: packages/cli/tests/{name}.test.ts", run.stderr)

    def test_build_must_produce_binary_and_subprocess_errors_propagate(self):
        with patch("verify.stage") as stage:
            with self.assertRaisesRegex(RuntimeError, "did not produce"):
                asyncio.run(verify.pipeline(self.output, self.build))
            self.assertFalse({"chromium", "webkit"} & {call.args[1] for call in stage.await_args_list})
        with self.assertRaisesRegex(RuntimeError, "exit 7"):
            asyncio.run(verify.stage(self.output, "failed", [sys.executable, "-c", "raise SystemExit(7)"]))

    def test_failed_browser_retry_uses_the_tested_binary_and_only_failed_cases(self):
        binary = self.build / "agentx"
        binary.write_text("new build")
        report = self.output / "reports/run-one/report.json"
        report.parent.mkdir(parents=True)
        results = [{"case": "desktop.chat", "passed": True}, {"case": "mobile.chat", "passed": False}]
        report.write_text(json.dumps({"browser": "chromium", "results": results}))
        with contextlib.redirect_stderr(io.StringIO()) as retry:
            verify.retain_failed_build(self.build, self.output / "reports")
        command = shlex.split(retry.getvalue())
        self.assertEqual(command[2:], ["bun", "run", "e2e", "--case", "mobile.chat"])
        saved = Path(command[1].removeprefix("AGENTX_E2E_BINARY="))
        self.assertNotIn(self.build, saved.parents)
        self.assertEqual(saved.read_text(), "new build")

    def test_coverage_and_both_complete_browser_reports_are_required(self):
        files = {FILE}
        scenarios = {"chat": ("", MARK + "\n" + ASSERT)}
        with self.assertRaisesRegex(RuntimeError, "Missing Bun coverage"):
            verify.validate(self.output, files, scenarios, [])
        report = self.output / "coverage" / "1" / "lcov.info"
        report.parent.mkdir(parents=True)
        report.write_text(lcov())
        for browser, device in [("chromium", "both"), ("webkit", "mobile")]:
            with self.assertRaisesRegex(ValueError, "Missing .* results"):
                verify.validate(self.output, files, scenarios, [])
            cases = select_cases(device, browser, [], (1, 1))
            results = [{"case": name, "lines": [2], "passed": True} for name in cases]
            path = self.output / "reports" / browser / "report.json"
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({"browser": browser, "results": results}))
        verify.validate(self.output, files, scenarios, [FILE])
        with self.assertRaisesRegex(RuntimeError, "missing line or function coverage"):
            verify.validate(self.output, files, scenarios, ["not-in-lcov.ts"])
        # UI component (.tsx) passes at 80% and fails below 80%.
        report.write_text(lcov(FILE, hit=8, lines=range(1, 9)))
        verify.validate(self.output, files, scenarios, [])
        report.write_text(lcov(FILE, hit=7, lines=range(1, 9)))
        with self.assertRaisesRegex(RuntimeError, "minimum 80%"):
            verify.validate(self.output, files, scenarios, [])
        # Incremental diff lines pass for modified UI file even with low overall function coverage.
        report.write_text(lcov(FILE, hit=2, lines=range(6, 10), total_lines=10))
        verify.validate(self.output, files, scenarios, [], {FILE: set(range(6, 11))})
        # Non-UI file still requires 90%.
        report.write_text(lcov(FILE, hit=8, lines=range(1, 9)) + lcov(SERVICE_FILE, hit=8, lines=range(1, 10)))
        with self.assertRaisesRegex(RuntimeError, "minimum 90%"):
            verify.validate(self.output, files, scenarios, [SERVICE_FILE])
        report.write_text(lcov(FILE, hit=8, lines=range(1, 9)))
        with self.assertRaisesRegex(RuntimeError, "missing executed E2E assertion"):
            verify.validate(self.output, files, {}, [])
