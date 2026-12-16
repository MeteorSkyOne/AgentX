"""Fast checks for the suite catalogue and CI sharding. No browser required."""

import ast
import unittest
from pathlib import Path

from catalog import CASES
from runner import select_cases


class RunnerTest(unittest.TestCase):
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
