"""Parallel, process-isolated Playwright tests against one compiled AgentX binary."""

import argparse
import fnmatch
import json
import math
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import suppress
from pathlib import Path

from catalog import CASES
from ui import BINARY, DEFAULT_BINARY

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MAX_CHROMIUM_JOBS = 20


def default_jobs(browser="chromium"):
    cpus = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 2
    if browser == "webkit":
        return min(12, max(1, math.ceil(cpus / 3)))
    return min(MAX_CHROMIUM_JOBS, max(1, cpus // 2))


def positive(value):
    n = int(value)
    if n < 1:
        raise argparse.ArgumentTypeError("must be positive")
    return n


def shard(value):
    try:
        number, total = map(int, value.split("/"))
        if 1 <= number <= total:
            return number, total
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("expected INDEX/TOTAL, e.g. 1/4")


def select_cases(device, browser, patterns, partition):
    devices = ["desktop", "mobile"] if device == "both" else [device]
    # Start slow tests first and spread them evenly across CI runners.
    cases = sorted(CASES, key=lambda c: -c.weight)
    names = [
        f"{d}.{c.module}"
        for c in cases
        for d in devices
        if c.device in ("both", d) and (browser == "chromium" or c.webkit)
    ]
    if len(set(names)) != len(names):
        raise ValueError("Duplicate scenario ID")
    if patterns:
        selected = set()
        for pattern in patterns:
            glob = pattern if "." in pattern else "*." + pattern
            hits = fnmatch.filter(names, glob)
            if not hits:
                raise ValueError(f"No matching case: {pattern}")
            selected.update(hits)
        names = [n for n in names if n in selected]
    number, total = partition
    if total > len(names):
        raise ValueError(f"Cannot split {len(names)} cases into {total} non-empty shards")
    return names[number - 1 :: total]


def terminate(proc):
    # The kernel and shell children share the worker process group.
    with suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGTERM)
    with suppress(subprocess.TimeoutExpired):
        proc.wait(timeout=6)
    with suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGKILL)
    proc.wait()


def worker_python(env):
    # Keep the optional checkout-local Playwright and its browsers together.
    # An explicitly activated virtual environment or browser cache takes priority.
    local = ROOT / ".playwright-libs"
    python = local / "venv/bin/python3"
    if sys.prefix == sys.base_prefix and os.access(python, os.X_OK):
        env.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(local))
        return str(python)
    return sys.executable


def launch_local_webkit(device):
    # The optional launcher loads checkout-local Linux libraries, then calls
    # e2e:webkit again. Forward the original device, even from the "both" CLI.
    launcher = ROOT / ".playwright-libs/run-webkit"
    if (
        sys.prefix == sys.base_prefix
        and "PLAYWRIGHT_BROWSERS_PATH" not in os.environ
        and "AGENTX_WEBKIT_WRAPPED" not in os.environ
        and os.access(launcher, os.X_OK)
    ):
        cmd = [str(launcher), "--device", device, *sys.argv[1:]]
        os.execve(launcher, cmd, {**os.environ, "AGENTX_WEBKIT_WRAPPED": "1"})


def run_one(name, args, output, stop):
    device, module = name.split(".")
    path = output / name
    path.mkdir()
    started = time.monotonic()
    reason = ""
    log_path = path / "output.log"
    with tempfile.TemporaryDirectory(prefix="agentx-" + name + "-") as tmp, log_path.open("w") as log:
        # Keep the browser cache available, but isolate app settings, temp files and Git configuration.
        env = {k: v for k, v in os.environ.items() if not k.startswith(("AGENTX_", "GIT_"))}
        env.update(TMPDIR=tmp, PYTHONDONTWRITEBYTECODE="1", GIT_CONFIG_GLOBAL=os.devnull)
        env["AGENTX_E2E_BINARY"] = BINARY
        cmd = [worker_python(env), "-u", str(HERE / "worker.py"), module, device, args.browser, tmp, str(path)]
        if args.record_lines:
            cmd.append("--record-lines")
        proc = subprocess.Popen(
            cmd, env=env, cwd=tmp, stdout=log, stderr=subprocess.STDOUT, start_new_session=True
        )
        try:
            while proc.poll() is None:
                if stop.wait(0.1) or time.monotonic() - started > args.timeout:
                    reason = "interrupted" if stop.is_set() else f"timeout ({args.timeout}s)"
                    break
        finally:
            if proc.poll() is None:
                terminate(proc)
    if proc.returncode and not reason:
        reason = f"worker exited {proc.returncode}"
    return {
        "case": name,
        "lines": json.loads((path / "lines.json").read_text()) if args.record_lines and not reason else [],
        "passed": not reason,
        "seconds": round(time.monotonic() - started, 2),
        "error": reason,
        "log": str(log_path.relative_to(output)),
    }


def failure_excerpt(log):
    # Playwright's internal stack often pushes the scenario source line out of the tail.
    if len(log) <= 5000:
        return log
    return log[:1500] + "\n...\n" + log[-3500:]


def run_cases(names, args, output):
    stop = threading.Event()
    results = []
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = {pool.submit(run_one, name, args, output, stop): name for name in names}
        try:
            for future in as_completed(futures):
                if stop.is_set():
                    break
                result = future.result()
                results.append(result)
                status = "PASS" if result["passed"] else "FAIL"
                print(f"{status} {result['case']} ({result['seconds']}s) {result['error']}".rstrip(), flush=True)
                if not result["passed"]:
                    print(failure_excerpt((output / result["log"]).read_text(errors="replace")), flush=True)
        except KeyboardInterrupt:
            print("Stopping workers...", file=sys.stderr)
        finally:
            stop.set()
            for future in futures:
                future.cancel()
    return results


def main(default_device="both"):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", choices=["desktop", "mobile", "both"], default=default_device)
    parser.add_argument(
        "--browser",
        choices=["chromium", "webkit"],
        default="chromium",
        help="Chromium full suite or WebKit smoke subset",
    )
    parser.add_argument("-j", "--jobs", type=positive, default=os.getenv("AGENTX_E2E_JOBS"))
    parser.add_argument("--timeout", type=positive, default=120, help="seconds per scenario")
    parser.add_argument(
        "--case", action="append", default=[], help="repeatable glob, e.g. mobile.chat or diagram_*"
    )
    parser.add_argument("--shard", type=shard, default=(1, 1), help="run one partition, e.g. 2/4")
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--record-lines", action="store_true", help="record executed scenario lines for CI")
    parser.add_argument("--output", type=Path, default=ROOT / ".agentx-e2e")
    args = parser.parse_args()
    if args.jobs is None:
        args.jobs = default_jobs(args.browser)
    try:
        names = select_cases(args.device, args.browser, args.case, args.shard)
    except ValueError as err:
        parser.error(str(err))
    if args.list:
        print("\n".join(names))
        return 0
    if not os.access(BINARY, os.X_OK):
        parser.error("Build the application first with bun run build:bin")
    if not __debug__:
        parser.error("Python assertions must be enabled")
    if args.browser == "webkit":
        launch_local_webkit(args.device)
    args.output.mkdir(parents=True, exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="run-", dir=args.output.resolve()))
    print(f"Running {len(names)} cases on {args.browser}, jobs={args.jobs}, reports: {output}", flush=True)
    start = time.monotonic()
    results = run_cases(names, args, output)
    elapsed = round(time.monotonic() - start, 2)
    passed = sum(r["passed"] for r in results)
    report = {
        "browser": args.browser,
        "jobs": args.jobs,
        "seconds": elapsed,
        "total": len(names),
        "passed": passed,
        "results": results,
    }
    (output / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"{passed}/{len(names)} passed in {elapsed}s", flush=True)
    failed = set(names) - {r["case"] for r in results if r["passed"]}
    if failed and BINARY == str(DEFAULT_BINARY.resolve()):
        print(f"Retry: bun run e2e --browser {args.browser} " + " ".join(f"--case {n}" for n in sorted(failed)))
    elif failed:
        print("Failed cases in isolated build: " + ", ".join(sorted(failed)))
    return int(bool(failed))


if __name__ == "__main__":
    sys.exit(main())
