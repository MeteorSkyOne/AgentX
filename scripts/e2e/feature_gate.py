"""Enforce per-file feature coverage using CI's Bun and Chromium results."""

import argparse
import ast
import json
import os
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

from runner import select_cases

FEATURE = re.compile(r"^feat(?:\([^)]+\))?!?:\s", re.IGNORECASE)
SOURCE = re.compile(r"^(?:packages|plugins)/[^/]+/(?:(?:src|web)/.*)?[^/]+\.[cm]?[jt]sx?$")
UI_COMPONENT = re.compile(r"\.[cm]?[jt]sx$")
HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
MARKER = re.compile(r"# covers(?:\[(desktop|mobile|api|cli)\])?:\s+(.+)")
DEVICES = {"desktop", "mobile"}
DEFAULT_MIN_COVERAGE = 90
UI_MIN_COVERAGE = 80


def is_ui_component(path):
    return bool(UI_COMPONENT.search(path))


def min_coverage(path):
    return UI_MIN_COVERAGE if is_ui_component(path) else DEFAULT_MIN_COVERAGE


def git(*args):
    return subprocess.check_output(["git", *args], text=True)


def event_base(event):
    if "pull_request" in event:
        # actions/checkout tests the PR merge commit against this exact base.
        return event["pull_request"]["base"]["sha"]
    before = event["before"]
    if before != "0" * 40:
        return before
    # A new branch has no before SHA. Use the parent of the first pushed commit
    # when available, otherwise compare with the default branch.
    commits = event.get("commits", [])
    if commits:
        parents = git("show", "-s", "--format=%P", commits[0]["id"]).split()
        if parents:
            return parents[0]
        return subprocess.check_output(["git", "hash-object", "-t", "tree", "--stdin"], input=b"").decode().strip()
    return git("merge-base", "HEAD", "origin/" + event["repository"]["default_branch"]).strip()


def production(path):
    return (
        bool(SOURCE.fullmatch(path))
        and not re.search(r"\.(?:d|test|spec)\.[cm]?[jt]sx?$", path)
        and not set(Path(path).parts) & {"tests", "__tests__", "__mocks__"}
    )


def scope(base, feature=False, *, worktree=False):
    # No rename detection: moving a file must never hide the destination from the gate.
    diff = ["diff", "--no-renames", "--name-only", "-z", base]
    if not worktree:
        diff.append("HEAD")
    changed = set(git(*diff, "--diff-filter=ACMT").split("\0")) - {""}
    revision = "HEAD" if git("cat-file", "-t", base).strip() == "tree" else f"{base}..HEAD"
    subjects = git("log", "--format=%s", revision).splitlines()
    new = set(git(*diff, "--diff-filter=A").split("\0"))
    if worktree:
        # git diff includes staged and unstaged edits, but omits untracked sources and scenarios.
        untracked = git("ls-files", "--others", "--exclude-standard", "-z", "--", "packages", "plugins", "scripts/e2e")
        new.update(untracked.split("\0"))
        changed.update(new - {""})
    sources = {p for p in changed if production(p)}
    if not (feature or any(FEATURE.match(s) for s in subjects) or sources & new):
        return set(), {}
    scenarios = {}
    for path in sorted(changed):
        if re.fullmatch(r"scripts/e2e/\w+\.py", path):
            old = "" if path in new else git("show", f"{base}:{path}")
            current = Path(path).read_text() if worktree else git("show", f"HEAD:{path}")
            scenarios[Path(path).stem] = (old, current)
    return sources, scenarios


def changed_lines(base, files, *, worktree=False):
    """Map each file to added/modified line numbers, or None for full-file checks."""
    if not files:
        return {}
    diff = ["-c", "core.quotePath=false", "diff", "--no-renames", "--no-ext-diff", "--name-only", "-z", base]
    if not worktree:
        diff.append("HEAD")
    new = set(git(*diff, "--diff-filter=A").split("\0")) - {""}
    if worktree:
        untracked = git(
            "-c",
            "core.quotePath=false",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            "packages",
            "plugins",
            "scripts/e2e",
        )
        new.update(set(untracked.split("\0")) - {""})
    modified = (set(git(*diff, "--diff-filter=MT").split("\0")) - {""}) & files - new
    result = {path: None for path in files}
    if not modified:
        return result
    for path in modified:
        result[path] = set()
    args = ["-c", "core.quotePath=false", "diff", "--no-renames", "--no-ext-diff", "--unified=0", base]
    if not worktree:
        args.append("HEAD")
    args.extend(["--", *sorted(modified)])
    current = None
    rem_old = rem_new = 0
    for raw in git(*args).splitlines():
        if rem_old or rem_new:
            if raw.startswith("-"):
                rem_old -= 1
            elif raw.startswith("+"):
                rem_new -= 1
            elif raw.startswith(" "):
                rem_old -= 1
                rem_new -= 1
            continue
        if raw.startswith("+++ b/"):
            candidate = raw.removeprefix("+++ b/")
            current = candidate if candidate in result and result[candidate] is not None else None
        elif raw.startswith("@@ ") and current is not None:
            match = HUNK.match(raw)
            if match:
                rem_old = int(match.group(2)) if match.group(2) is not None else 1
                new_start = int(match.group(3))
                rem_new = int(match.group(4)) if match.group(4) is not None else 1
                if rem_new:
                    result[current].update(range(new_start, new_start + rem_new))
    return result


def coverage_errors(files, directory, diff_lines=None):
    """Combine hits only for compatible executable-line maps.

    Newly added files (or files mapped to None in diff_lines) require full-file
    line and function coverage. Modified existing files require incremental
    coverage on added/modified executable lines. UI components (.tsx/.jsx)
    require 80%; all other production files require 90%.
    """
    lines = defaultdict(lambda: defaultdict(set))
    funcs = defaultdict(list)
    for report in directory.rglob("lcov.info"):
        for record in report.read_text().split("end_of_record"):
            path = None
            total = hits = None
            executable = set()
            covered = set()
            for raw in record.splitlines():
                key, _, value = raw.partition(":")
                if key == "SF":
                    path = os.path.relpath(value)
                    if path not in files:
                        break
                elif key == "DA" and path:
                    line, count, *_ = value.split(",")
                    lineno = int(line)
                    executable.add(lineno)
                    if int(count) > 0:
                        covered.add(lineno)
                elif key == "FNF":
                    total = int(value)
                elif key == "FNH":
                    hits = int(value)
            if path in files and executable and total is not None and hits is not None:
                if not 0 <= hits <= total:
                    raise ValueError(f"Invalid function counts for {path} in {report}")
                lines[path][frozenset(executable)].update(covered)
                funcs[path].append((hits, total))

    errors = []
    for path in sorted(files):
        threshold = min_coverage(path)
        target_lines = diff_lines.get(path) if diff_lines is not None else None
        if target_lines is not None:
            if not target_lines:
                print(f"PASS {path}: changed lines 0/0 (no added or modified lines)")
                continue
            if not lines[path]:
                errors.append(f"{path}: missing line coverage")
                continue
            candidates = [
                (len(visited & scoped), len(scoped))
                for mapping, visited in lines[path].items()
                if (scoped := mapping & target_lines)
            ]
            if not candidates:
                print(f"PASS {path}: changed lines 0/0 (no executable changes)")
                continue
            covered, count = max(candidates, key=lambda pair: (pair[0] / pair[1], pair[1]))
            summary = f"{path}: changed lines {covered}/{count} ({covered / count:.2%})"
            if 100 * covered < threshold * count:
                errors.append(f"{summary} (minimum {threshold}%)")
            else:
                print("PASS", summary)
            continue

        if not lines[path] or not funcs[path]:
            errors.append(f"{path}: missing line or function coverage")
            continue
        # Bun can mark extra lines as uncovered if a module was only imported.
        # Keep the strongest observed coverage instead of inflating the denominator.
        covered, count = max(
            ((len(visited), len(mapping)) for mapping, visited in lines[path].items()),
            key=lambda pair: (pair[0] / pair[1], pair[1]),
        )
        # Without identities, adding FNH across batches could count the same function twice.
        hit = max(h for h, _ in funcs[path])
        found = max(n for _, n in funcs[path])
        summary = f"{path}: lines {covered}/{count} ({covered / count:.2%}), functions {hit}/{found}"
        if found:
            summary += f" ({hit / found:.2%})"
        if 100 * covered < threshold * count or 100 * hit < threshold * found:
            errors.append(f"{summary} (minimum {threshold}% each)")
        else:
            print("PASS", summary)
    return errors


def assertions(source):
    """Ignore edits to comments, whitespace and assertion failure messages."""
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Assert):
            expr = node.test
            if not any(isinstance(n, (ast.Name, ast.Call)) for n in ast.walk(expr)):
                continue
        elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
            expr = node.value
            if not (
                isinstance(expr.func, ast.Attribute)
                and expr.func.attr.startswith(("to_", "not_to_"))
                and any(
                    isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "expect"
                    for n in ast.walk(expr)
                )
            ):
                continue
        else:
            continue
        yield node.lineno, ast.dump(expr)


def evidence(directory, browser="chromium"):
    device = "mobile" if browser == "webkit" else "both"
    expected = set(select_cases(device, browser, [], (1, 1)))
    label = "WebKit" if browser == "webkit" else "Chromium"
    executed = {}
    for path in directory.rglob("report.json"):
        report = json.loads(path.read_text())
        if report["browser"] != browser:
            continue
        for result in report["results"]:
            name = result["case"]
            if name not in expected or name in executed or not result["passed"] or not result["lines"]:
                raise ValueError(f"Invalid, duplicate, failed or unrecorded {label} result: {name}")
            executed[name] = set(result["lines"])
    if missing := expected - executed.keys():
        raise ValueError(f"Missing {label} results: " + ", ".join(sorted(missing)))
    return executed


def e2e_errors(files, scenarios, executed):
    needed = defaultdict(set)
    seen = defaultdict(set)
    for module, (old, new) in scenarios.items():
        previous = {signature for _, signature in assertions(old)}
        lines = new.splitlines()
        for line, signature in assertions(new):
            if line < 2 or signature in previous:
                continue
            marker = MARKER.fullmatch(lines[line - 2].strip())
            if not marker:
                continue
            device, paths = marker.groups()
            for path in set(paths.split()) & files:
                if device in ("api", "cli") and (
                    "/web/" in path or path.startswith("packages/web-core/") or path.endswith(("tsx", "jsx"))
                ):
                    continue
                required = {device} if device else DEVICES
                needed[path].update(required)
                for platform in DEVICES:
                    case = f"{platform}.{module}"
                    if line in executed.get(case, ()):
                        seen[path].add(device if device in ("api", "cli") else platform)
                        print(f"E2E {path} <- {case}:{line}")
    errors = []
    for path in sorted(files):
        missing = (needed[path] or DEVICES) - seen[path]
        if missing:
            errors.append(
                f"{path}: missing executed E2E assertion ({', '.join(sorted(missing))}). "
                "Add # covers: <source-path> immediately above a new or changed assertion."
            )
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", help="base commit for local runs, defaults to GitHub event")
    parser.add_argument("--feature", action="store_true", help="force feature checks")
    parser.add_argument("--coverage", type=Path, required=True)
    parser.add_argument("--reports", type=Path, required=True)
    args = parser.parse_args()
    event = {} if args.base else json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    base = args.base or event_base(event)
    pr = event.get("pull_request", {})
    feature = (
        args.feature
        or FEATURE.match(pr.get("title", ""))
        or any(label["name"] in ("feature", "feat") for label in pr.get("labels", []))
    )
    files, scenarios = scope(base, feature)
    print(f"Comparing {base}..HEAD. Checking {len(files)} feature source files.", flush=True)
    if not files:
        return 0
    diff_lines = changed_lines(base, files)
    errors = coverage_errors(files, args.coverage, diff_lines)
    errors.extend(e2e_errors(files, scenarios, evidence(args.reports)))
    for message in errors:
        print("FAIL", message, file=sys.stderr)
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
