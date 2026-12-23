"""Fast checks for the suite catalogue and CI sharding. No browser required."""

import ast
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from catalog import CASES
from runner import default_jobs, failure_excerpt, launch_local_webkit, select_cases, worker_python


class RunnerTest(unittest.TestCase):
    def test_long_failure_keeps_scenario_line_and_error(self):
        log = "settings.py:71\n" + "playwright internals\n" * 500 + "timed out\nPOST /check pending"
        excerpt = failure_excerpt(log)
        self.assertTrue(excerpt.startswith("settings.py:71"))
        self.assertTrue(excerpt.endswith("timed out\nPOST /check pending"))
        self.assertLess(len(excerpt), len(log))
        self.assertEqual(failure_excerpt("short"), "short")

    def test_standalone_jobs_respect_cpu_affinity_and_limit_browser_count(self):
        for cpus, chromium, webkit in [(1, 1, 1), (4, 2, 2), (7, 3, 3), (24, 12, 8), (40, 20, 12), (128, 20, 12)]:
            with self.subTest(cpus=cpus), patch(
                "runner.os.sched_getaffinity", return_value=range(cpus), create=True
            ):
                self.assertEqual(default_jobs("chromium"), chromium)
                self.assertEqual(default_jobs("webkit"), webkit)

    def test_long_flows_start_before_short_checks_without_dropping_weight_zero(self):
        for engine in ("chromium", "webkit"):
            names = select_cases("mobile", engine, ["web_assets", "notes", "queue_stop"], (1, 1))
            self.assertEqual(names, ["mobile.notes", "mobile.queue_stop", "mobile.web_assets"])

    @patch("runner.os.execve")
    def test_webkit_launcher_preserves_selection_and_never_recurses(self, execute):
        args = ["--browser", "webkit", "--case", "desktop.web_assets", "--jobs", "2"]
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch("runner.ROOT", Path(tmp)),
            patch("runner.sys.prefix", sys.base_prefix),
            patch("runner.sys.argv", ["runner.py", *args]),
            patch.dict(os.environ, {"AGENTX_E2E_BINARY": "/fresh/agentx"}, clear=True),
        ):
            launch_local_webkit("both")
            execute.assert_not_called()
            launcher = Path(tmp, ".playwright-libs/run-webkit")
            launcher.parent.mkdir()
            launcher.touch(mode=0o700)
            launch_local_webkit("both")
            path, cmd, env = execute.call_args.args
            self.assertEqual(path, launcher)
            self.assertEqual(cmd, [str(launcher), "--device", "both", *args])
            self.assertEqual(env["AGENTX_E2E_BINARY"], "/fresh/agentx")
            with patch.dict(os.environ, env):
                launch_local_webkit("mobile")
            with patch.dict(os.environ, {"PLAYWRIGHT_BROWSERS_PATH": "custom"}):
                launch_local_webkit("mobile")
            with patch("runner.sys.prefix", "active-venv"):
                launch_local_webkit("mobile")
            execute.assert_called_once()

    def test_optional_local_browser_environment(self):
        with tempfile.TemporaryDirectory() as tmp, patch("runner.ROOT", Path(tmp)), patch(
            "runner.sys.prefix", sys.base_prefix
        ):
            env = {}
            self.assertEqual(worker_python(env), sys.executable)
            self.assertEqual(env, {})
            local = Path(tmp, ".playwright-libs")
            python = local / "venv/bin/python3"
            python.parent.mkdir(parents=True)
            python.symlink_to(sys.executable)
            self.assertEqual(worker_python(env), str(python))
            self.assertEqual(env, {"PLAYWRIGHT_BROWSERS_PATH": str(local)})
            env["PLAYWRIGHT_BROWSERS_PATH"] = "custom"
            self.assertEqual(worker_python(env), str(python))
            self.assertEqual(env["PLAYWRIGHT_BROWSERS_PATH"], "custom")
            with patch("runner.sys.prefix", "another-venv"):
                self.assertEqual(worker_python({}), sys.executable)

    def test_registered_cases(self):
        modules = {c.module for c in CASES}
        self.assertEqual(len(modules), len(CASES))
        for c in CASES:
            self.assertIn(c.setup, ("standard", "empty", "dense", "migrated"))
            self.assertIn(c.device, ("both", "desktop", "mobile"))
        discovered = set()
        for file in Path(__file__).parent.glob("*.py"):
            tree = ast.parse(file.read_text())
            if any(isinstance(node, ast.FunctionDef) and node.name == "run" for node in tree.body):
                discovered.add(file.stem)
        self.assertEqual(discovered, modules)

    def test_ci_partitions_are_complete_and_disjoint(self):
        all_names = select_cases("both", "chromium", [], (1, 1))
        parts = [
            name
            for device in ("desktop", "mobile")
            for n in (1, 2)
            for name in select_cases(device, "chromium", [], (n, 2))
        ]
        self.assertCountEqual(parts, all_names)
        webkit = select_cases("mobile", "webkit", [], (1, 1))
        self.assertTrue(webkit)
        self.assertTrue(set(webkit) <= set(all_names))

    def test_filters_are_deduplicated_and_typos_fail(self):
        hits = select_cases("both", "chromium", ["chat", "mobile.ch*t"], (1, 1))
        self.assertCountEqual(hits, ["mobile.chat", "desktop.chat"])
        with self.assertRaises(ValueError):
            select_cases("both", "chromium", ["chat", "nonexistent"], (1, 1))
        with self.assertRaises(ValueError):
            select_cases("desktop", "chromium", ["chat"], (1, 2))


if __name__ == "__main__":
    unittest.main()
