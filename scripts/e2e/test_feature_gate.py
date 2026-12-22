"""Exercise feature CI using local commits, LCOV and sharded test reports."""

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feature_gate import (
    changed_lines,
    coverage_errors,
    e2e_errors,
    event_base,
    is_ui_component,
    main,
    min_coverage,
    production,
    scope,
)
from runner import select_cases

FILE = "packages/example/src/view.tsx"
SERVICE_FILE = "packages/example/src/service.ts"
MARK = "# covers: " + FILE
ASSERT = 'expect(page.get_by_text("Saved")).to_be_visible()'
GATE = Path(__file__).resolve().with_name("feature_gate.py")


def lcov(path=FILE, hit=9, lines=range(1, 10), total_lines=10):
    return (
        f"SF:{path}\nFNF:10\nFNH:{hit}\n"
        + "".join(f"DA:{n},{int(n in lines)}\n" for n in range(1, total_lines + 1))
        + "end_of_record\n"
    )


class CoverageTest(unittest.TestCase):
    def test_thresholds_distinguish_ui_components_from_other_sources(self):
        self.assertTrue(is_ui_component(FILE))
        self.assertTrue(is_ui_component("plugins/demo/src/web/Panel.jsx"))
        self.assertFalse(is_ui_component(SERVICE_FILE))
        self.assertFalse(is_ui_component("plugins/demo/src/web/useController.ts"))
        self.assertEqual(min_coverage(FILE), 80)
        self.assertEqual(min_coverage(SERVICE_FILE), 90)

    def test_per_file_boundaries_and_missing_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            report = root / "lcov.info"
            # UI component (.tsx) requires 80% lines and functions when checked as a full/new file.
            report.write_text(lcov(FILE, hit=8, lines=range(1, 9)))
            self.assertEqual(coverage_errors({FILE}, root), [])
            self.assertEqual(len(coverage_errors({FILE, FILE + ".js"}, root)), 1)
            report.write_text(lcov(FILE, hit=7, lines=range(1, 10)) + lcov("other.ts", 10))
            self.assertIn("minimum 80%", coverage_errors({FILE}, root)[0])
            report.write_text(lcov(FILE, hit=10, lines=range(1, 8)))
            self.assertIn("minimum 80%", coverage_errors({FILE}, root)[0])
            # Non-UI source (.ts) requires 90% lines and functions.
            report.write_text(lcov(SERVICE_FILE, hit=9, lines=range(1, 10)))
            self.assertEqual(coverage_errors({SERVICE_FILE}, root), [])
            report.write_text(lcov(SERVICE_FILE, hit=8, lines=range(1, 10)))
            self.assertIn("minimum 90%", coverage_errors({SERVICE_FILE}, root)[0])
            report.write_text(lcov(SERVICE_FILE, hit=10, lines=range(1, 9)))
            self.assertIn("minimum 90%", coverage_errors({SERVICE_FILE}, root)[0])

    def test_union_lines_but_do_not_sum_functions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            report = root / "lcov.info"
            report.write_text(
                lcov(SERVICE_FILE, hit=8, lines=range(1, 6)) + lcov(SERVICE_FILE, hit=8, lines=range(6, 11))
            )
            self.assertTrue(coverage_errors({SERVICE_FILE}, root))
            report.write_text(
                lcov(SERVICE_FILE, hit=9, lines=range(1, 6)) + lcov(SERVICE_FILE, hit=7, lines=range(6, 11))
            )
            self.assertEqual(coverage_errors({SERVICE_FILE}, root), [])

    def test_import_only_map_does_not_dilute_full_test(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            imported = lcov(SERVICE_FILE, hit=1, lines=[1]).replace("end_of_record", "DA:11,0\nend_of_record")
            (root / "lcov.info").write_text(lcov(SERVICE_FILE) + imported)
            self.assertEqual(coverage_errors({SERVICE_FILE}, root), [])
            (root / "lcov.info").write_text(lcov(SERVICE_FILE, hit=11))
            with self.assertRaisesRegex(ValueError, "Invalid function counts"):
                coverage_errors({SERVICE_FILE}, root)

    def test_incremental_coverage_checks_changed_executable_lines_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            report = root / "lcov.info"
            # Legacy file has low overall coverage (lines 1-10 uncovered, 2/10 funcs),
            # but 8/10 changed lines (11-20) are covered -> UI component passes at 80%.
            report.write_text(lcov(FILE, hit=2, lines=range(11, 19), total_lines=20))
            self.assertEqual(coverage_errors({FILE}, root, {FILE: set(range(11, 21))}), [])
            # 7/10 changed lines fails UI 80% threshold.
            report.write_text(lcov(FILE, hit=10, lines=range(11, 18), total_lines=20))
            errors = coverage_errors({FILE}, root, {FILE: set(range(11, 21))})
            self.assertEqual(len(errors), 1)
            self.assertIn("minimum 80%", errors[0])
            # Non-UI file needs 90% of changed lines even if overall file coverage is high.
            report.write_text(lcov(SERVICE_FILE, hit=10, lines=list(range(1, 11)) + list(range(11, 19)), total_lines=20))
            errors = coverage_errors({SERVICE_FILE}, root, {SERVICE_FILE: set(range(11, 21))})
            self.assertEqual(len(errors), 1)
            self.assertIn("minimum 90%", errors[0])
            report.write_text(lcov(SERVICE_FILE, hit=1, lines=range(11, 20), total_lines=20))
            self.assertEqual(coverage_errors({SERVICE_FILE}, root, {SERVICE_FILE: set(range(11, 21))}), [])
            # Pure deletions or non-executable changed lines pass without error.
            self.assertEqual(coverage_errors({SERVICE_FILE}, root, {SERVICE_FILE: set()}), [])
            self.assertEqual(coverage_errors({SERVICE_FILE}, root, {SERVICE_FILE: {99, 100}}), [])
            # An import-only batch without the changed lines must not hide an uncovered batch.
            import_only = f"SF:{SERVICE_FILE}\nFNF:1\nFNH:1\nDA:1,1\nend_of_record\n"
            uncovered = f"SF:{SERVICE_FILE}\nFNF:2\nFNH:1\nDA:1,1\nDA:15,0\nend_of_record\n"
            report.write_text(import_only + uncovered)
            self.assertTrue(coverage_errors({SERVICE_FILE}, root, {SERVICE_FILE: {15}}))


class EvidenceTest(unittest.TestCase):
    def test_unrelated_or_unexecuted_assertions_do_not_count(self):
        rows = {"desktop.chat": {2}, "mobile.chat": {2}}
        for code in ("assert True", "pass", "page.reload()", "if False:\n    " + ASSERT):
            with self.subTest(code=code):
                self.assertTrue(e2e_errors({FILE}, {"chat": ("", MARK + "\n" + code)}, rows))
        self.assertTrue(e2e_errors({FILE}, {"chat": (ASSERT, MARK + "\n" + ASSERT)}, rows))
        self.assertTrue(e2e_errors({FILE}, {"chat": ("", MARK + "\n" + ASSERT)}, {"desktop.chat": {2}}))
        self.assertTrue(e2e_errors({FILE}, {"other": ("", MARK + "\n" + ASSERT)}, rows))

    def test_executed_new_assertion_and_device_scope(self):
        rows = {"desktop.chat": {2}, "mobile.chat": {2}}
        case = {"chat": ("", MARK + "\n" + ASSERT)}
        self.assertEqual(e2e_errors({FILE}, case, rows), [])
        mobile = {"chat": ("", f"# covers[mobile]: {FILE}\nassert result.ok")}
        self.assertEqual(e2e_errors({FILE}, mobile, {"mobile.chat": {2}}), [])
        self.assertTrue(e2e_errors({FILE}, mobile, {"desktop.chat": {2}}))

    def test_scoped_paths(self):
        for name in [FILE, "plugins/test/schema.ts", "packages/cli/web/main.tsx", "plugins/demo/src/a/b.ts"]:
            self.assertTrue(production(name), name)
        for name in [
            "legacy/tools.ts",
            "scripts/demo.ts",
            "packages/a/src/types.d.ts",
            "plugins/p/src/test.spec.tsx",
            "packages/p/tests/index.ts",
        ]:
            self.assertFalse(production(name), name)

    def test_api_proof_cannot_replace_browser_coverage(self):
        backend = "packages/kernel/src/routes.ts"
        scenario = {"chat": ("", f"# covers[api]: {backend} {FILE}\nassert response.ok")}
        errors = e2e_errors({backend, FILE}, scenario, {"desktop.chat": {2}})
        self.assertEqual(len(errors), 1)
        self.assertIn(FILE, errors[0])


class FeatureBranchTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.enterContext(contextlib.chdir(folder.name))
        self.git("init", "-q")
        self.git("config", "user.name", "CI")
        self.git("config", "user.email", "ci@example.invalid")
        Path(FILE).parent.mkdir(parents=True)
        Path(FILE).write_text("export const value = 0;\n")
        self.commit("chore(repo): baseline")
        self.base = self.git("rev-parse", "HEAD")

    def git(self, *args):
        return subprocess.check_output(["git", *args], text=True).strip()

    def commit(self, title):
        self.git("add", ".")
        self.git("commit", "-qm", title)

    def test_local_scope_includes_uncommitted_code_and_uses_current_scenario_lines(self):
        scenario = Path("scripts/e2e/chat.py")
        scenario.parent.mkdir(parents=True)
        scenario.write_text("assert original()")
        self.commit("test(web): initial scenario")
        Path(FILE).write_text("export const value = 1;\n")
        self.git("add", FILE)
        other = Path("packages/example/src/new.ts")
        other.write_text("export const extra = 1;\n")
        scenario.write_text(MARK + "\n" + ASSERT)
        self.assertEqual(scope("HEAD"), (set(), {}))
        files, scenarios = scope("HEAD", worktree=True)
        self.assertEqual(files, {FILE, str(other)})
        self.assertEqual(scenarios["chat"], ("assert original()", scenario.read_text()))
        other.unlink()
        self.assertEqual(scope("HEAD", worktree=True), (set(), {}))
        self.assertEqual(scope("HEAD", feature=True, worktree=True)[0], {FILE})

    def test_detection_across_push_and_pr(self):
        empty = event_base({"before": "0" * 40, "commits": [{"id": self.base}]})
        self.assertEqual(scope(empty)[0], {FILE})
        Path(FILE).write_text("export const value = 1;\n")
        self.commit("fix(web): correct count")
        self.assertEqual(scope(self.base)[0], set())
        self.assertEqual(scope(self.base, feature=True)[0], {FILE})
        other = "plugins/new/src/index.ts"
        Path(other).parent.mkdir(parents=True)
        Path(other).write_text("export const value = 2;\n")
        self.commit("chore(repo): add module")
        self.assertIn(other, scope("HEAD~1")[0])
        self.assertEqual(event_base({"before": self.base}), self.base)
        self.assertEqual(event_base({"pull_request": {"base": {"sha": self.base}}}), self.base)
        self.assertEqual(event_base({"before": "0" * 40, "commits": [{"id": "HEAD~1"}]}), self.base)
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.assertEqual(event_base({"before": "0" * 40, "repository": {"default_branch": "main"}}), self.base)

    def test_pr_title_or_label_enforces_existing_file_changes(self):
        Path(FILE).write_text("export const value = 3;\n")
        self.commit("fix(web): change count")
        results = [
            {"case": name, "lines": [2], "passed": True} for name in select_cases("both", "chromium", [], (1, 1))
        ]
        Path("report.json").write_text(json.dumps({"browser": "chromium", "results": results}))
        Path("lcov.info").write_text(lcov())
        event = {"pull_request": {"base": {"sha": self.base}}}
        with (
            patch.object(sys, "argv", ["gate", "--coverage", ".", "--reports", "."]),
            patch.dict(os.environ, GITHUB_EVENT_PATH="event.json"),
            contextlib.redirect_stderr(io.StringIO()) as errors,
        ):
            Path("event.json").write_text(json.dumps(event))
            self.assertEqual(main(), 0)
            for meta in ({"title": "feat(web): count"}, {"labels": [{"name": "feature"}]}):
                event["pull_request"] = {"base": {"sha": self.base}, **meta}
                Path("event.json").write_text(json.dumps(event))
                self.assertEqual(main(), 1)
                self.assertIn("missing executed E2E assertion", errors.getvalue())
            Path("second").mkdir()
            Path("second/report.json").write_text(json.dumps({"browser": "webkit", "results": results}))
            self.assertEqual(main(), 1)
            Path("second/report.json").write_text(Path("report.json").read_text())
            with self.assertRaisesRegex(ValueError, "duplicate"):
                main()

    def test_changed_lines_tracks_modified_lines_and_keeps_new_files_full(self):
        Path(FILE).write_text("export const a = 1;\nexport const b = 2;\nexport const c = 3;\n")
        self.commit("chore(repo): expand baseline")
        base = self.git("rev-parse", "HEAD")
        # Modify line 2 and append line 4 in existing file; add brand new file.
        Path(FILE).write_text("export const a = 1;\nexport const b = 20;\nexport const c = 3;\nexport const d = 4;\n")
        added = Path(SERVICE_FILE)
        added.write_text("export const s = 1;\n")
        diff_wt = changed_lines(base, {FILE, SERVICE_FILE}, worktree=True)
        self.assertEqual(diff_wt[FILE], {2, 4})
        self.assertIsNone(diff_wt[SERVICE_FILE])
        self.commit("feat(web): modify ui and add service")
        diff_head = changed_lines(base, {FILE, SERVICE_FILE})
        self.assertEqual(diff_head[FILE], {2, 4})
        self.assertIsNone(diff_head[SERVICE_FILE])

    def test_cli_rejects_missing_e2e_low_coverage_and_partial_results(self):
        # Add 10 lines to existing UI file and create a brand new non-UI service file.
        Path(FILE).write_text("export const value = 0;\n" + "".join(f"export const v{n} = {n};\n" for n in range(2, 12)))
        Path(SERVICE_FILE).write_text("".join(f"export const s{n} = {n};\n" for n in range(1, 11)))
        self.commit("feat(web)!: show new result")
        test = Path("scripts/e2e/chat.py")
        test.parent.mkdir(parents=True)
        test.write_text(f"# covers: {FILE} {SERVICE_FILE}\n" + ASSERT)
        self.commit("test(web): exercise result")
        self.assertEqual(scope(self.base)[0], {FILE, SERVICE_FILE})
        report = Path("report.json")
        results = [
            {"case": name, "lines": [2], "passed": True} for name in select_cases("both", "chromium", [], (1, 1))
        ]
        data = {"browser": "chromium", "results": results}
        report.write_text(json.dumps(data))
        # Modified UI file: low overall function coverage (2/10), 8/10 changed lines (2..9) -> passes 80%!
        # New non-UI file: 9/10 lines and 9/10 functions -> passes 90%!
        valid_lcov = (
            lcov(FILE, hit=2, lines=range(2, 10), total_lines=11)
            + lcov(SERVICE_FILE, hit=9, lines=range(1, 10), total_lines=10)
        )
        Path("lcov.info").write_text(valid_lcov)

        def gate():
            return subprocess.run(
                [sys.executable, "-B", str(GATE), "--base", self.base, "--coverage", ".", "--reports", "."],
                check=False,
                capture_output=True,
                text=True,
            )

        ok = gate()
        self.assertEqual(ok.returncode, 0, ok.stderr)

        def rejected(message):
            result = gate()
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(message, result.stderr)

        # Modified UI file below 80% incremental line coverage fails.
        Path("lcov.info").write_text(
            lcov(FILE, hit=10, lines=range(2, 9), total_lines=11)
            + lcov(SERVICE_FILE, hit=9, lines=range(1, 10), total_lines=10)
        )
        rejected("minimum 80%")
        # New non-UI file below 90% fails.
        Path("lcov.info").write_text(
            lcov(FILE, hit=2, lines=range(2, 10), total_lines=11)
            + lcov(SERVICE_FILE, hit=8, lines=range(1, 10), total_lines=10)
        )
        rejected("minimum 90%")
        Path("lcov.info").unlink()
        rejected("missing line")
        Path("lcov.info").write_text(valid_lcov)
        next(r for r in results if r["case"] == "mobile.chat")["lines"] = [1]
        report.write_text(json.dumps(data))
        rejected("missing executed E2E assertion (mobile)")
        results.pop()
        report.write_text(json.dumps(data))
        rejected("Missing Chromium results")


if __name__ == "__main__":
    unittest.main()
