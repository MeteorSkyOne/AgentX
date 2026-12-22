"""Run the full local verification pipeline, sharing one build and one coverage run."""

import argparse
import asyncio
import json
import os
import shlex
import shutil
import signal
import sys
import tempfile
import time
from contextlib import suppress
from pathlib import Path

from feature_gate import changed_lines, coverage_errors, e2e_errors, evidence, scope
from runner import MAX_CHROMIUM_JOBS, ROOT


def browser_command(name):
    return ["bun", "run", "e2e" if name == "chromium" else "e2e:webkit"]


def retain_failed_build(build, reports):
    # A targeted rerun must use the exact tested binary, never an older dist/agentx.
    saved = build.with_name(build.name + "-failed")
    for path in reports.glob("*/report.json"):
        report = json.loads(path.read_text())
        failed = [r["case"] for r in report["results"] if not r["passed"]]
        if failed:
            if not saved.exists():
                (build / "agentx").rename(saved)
            cmd = browser_command(report["browser"])
            for case in failed:
                cmd.extend(["--case", case])
            print(f"Retry: AGENTX_E2E_BINARY={shlex.quote(str(saved))} {shlex.join(cmd)}", file=sys.stderr)


def resources(cpus):
    """Reserve independent CPU sets on large Linux hosts. Respect container affinity."""
    n = len(cpus)
    jobs = {
        "check": min(10, max(1, n // 4)),
        "chromium": min(MAX_CHROMIUM_JOBS, max(1, n // 3)),
        "webkit": min(4, max(1, n // 10)),
    }
    pins = {}
    if n >= 24 and shutil.which("taskset"):
        # The build finishes before Chromium starts, so they can share cores.
        check = n // 4
        webkit = n - n // 5
        pins = {
            "check": cpus[:check],
            "build": cpus[check : check + min(12, n // 4)],
            "chromium": cpus[check:webkit],
            "webkit": cpus[webkit:],
        }
    return jobs, pins


async def stage(output, name, cmd, cpus=(), **env):
    started = time.monotonic()
    print(f"START {name}  {' '.join(map(str, cmd))}", flush=True)
    if cpus:
        cmd = ["taskset", "-c", ",".join(map(str, cpus)), *cmd]
    path = output / f"{name}.log"
    with path.open("w") as log:
        proc = await asyncio.create_subprocess_exec(
            *cmd, env={**os.environ, **env}, stdout=log, stderr=log, start_new_session=True
        )
        try:
            code = await proc.wait()
        except asyncio.CancelledError:
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(proc.wait(), 10)
            except TimeoutError:
                with suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGKILL)
                await proc.wait()
            raise
    seconds = time.monotonic() - started
    text = path.read_text(errors="replace").strip()
    if code:
        print(text[-5000:], file=sys.stderr)
        raise RuntimeError(f"{name} failed after {seconds:.2f}s (exit {code}), see {path}")
    summary = text.splitlines()[-1] if text else ""
    if name == "catalogue":
        summary = next((line for line in text.splitlines() if line.startswith("Ran ")), "")
    print(f"PASS {name} ({seconds:.2f}s)  {summary}", flush=True)


async def pipeline(output, build):
    # Cancel isolated process groups even when the caller terminates verification.
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    cpus = (
        sorted(os.sched_getaffinity(0))
        if hasattr(os, "sched_getaffinity")
        else list(range(os.cpu_count() or 2))
    )
    jobs, pins = resources(cpus)
    go = os.getenv("GOMAXPROCS", "4")
    coverage = output / "coverage"
    reports = output / "reports"
    test_binary = build / "test-agentx"

    async def browsers():
        await stage(
            output,
            "build",
            ["bun", "run", "build:bin", "--test-dir", build.name],
            pins.get("build"),
            GOMAXPROCS=go,
        )
        binary = build / "agentx"
        if not os.access(binary, os.X_OK):
            raise RuntimeError(f"Build did not produce {binary}")
        # The concurrent installer test must never see a partially written executable.
        test_binary.symlink_to(binary.name)
        options = ["--record-lines", "--output", reports]

        async def browser(name, jobs_var):
            await stage(
                output,
                name,
                [*browser_command(name), *options],
                pins.get(name),
                AGENTX_E2E_BINARY=str(binary),
                AGENTX_E2E_JOBS=os.getenv(jobs_var, str(jobs[name])),
            )

        await asyncio.gather(browser("chromium", "AGENTX_E2E_JOBS"), browser("webkit", "AGENTX_WEBKIT_JOBS"))

    await asyncio.gather(
        browsers(),
        stage(
            output,
            "check",
            ["bun", "run", "check"],
            pins.get("check"),
            AGENTX_COVERAGE_DIR=str(coverage),
            AGENTX_VERIFY_BINARY=str(test_binary),
            AGENTX_TEST_JOBS=os.getenv("AGENTX_TEST_JOBS", str(jobs["check"])),
            GOMAXPROCS=go,
        ),
        stage(output, "catalogue", [sys.executable, "-B", "-m", "unittest", "discover", "-s", "scripts/e2e"]),
    )


def validate(output, files, scenarios, enforce, diff_lines=None):
    coverage = output / "coverage"
    if not any(coverage.rglob("lcov.info")):
        raise RuntimeError("Missing Bun coverage reports")
    chromium = evidence(output / "reports")
    evidence(output / "reports", "webkit")
    required = files | set(enforce)
    print(
        "Checking incremental coverage (90% non-UI, 80% UI components) "
        f"for {len(required)} files and E2E assertions for {len(files)}."
    )
    errors = coverage_errors(required, coverage, diff_lines) if required else []
    errors.extend(e2e_errors(files, scenarios, chromium))
    if errors:
        raise RuntimeError("\n".join(errors))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="HEAD", help="compare this revision with the current working tree")
    parser.add_argument(
        "--feature", action="store_true", help="require feature checks for edits to existing files"
    )
    parser.add_argument(
        "--enforce",
        action="append",
        default=[],
        help="additional source path requiring coverage (90%% non-UI, 80%% UI)",
    )
    args = parser.parse_args()
    started = time.monotonic()
    os.chdir(ROOT)
    files, scenarios = scope(args.base, args.feature, worktree=True)
    diff_lines = changed_lines(args.base, files | set(args.enforce), worktree=True)
    (ROOT / ".agentx-e2e").mkdir(exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="verify-", dir=ROOT / ".agentx-e2e"))
    (ROOT / "dist").mkdir(exist_ok=True)
    print(f"Verification logs and reports in {output}", flush=True)
    try:
        with tempfile.TemporaryDirectory(prefix="verify-", dir=ROOT / "dist") as build:
            try:
                asyncio.run(pipeline(output, Path(build)))
            except RuntimeError:
                retain_failed_build(Path(build), output / "reports")
                raise
        validate(output, files, scenarios, args.enforce, diff_lines)
    except (KeyboardInterrupt, asyncio.CancelledError):
        print("Verification interrupted", file=sys.stderr)
        return 130
    except (RuntimeError, ValueError, OSError) as exc:
        print(f"FAIL {exc}", file=sys.stderr)
        return 1
    finally:
        print(f"Total verification time {(time.monotonic() - started):.2f}s", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
