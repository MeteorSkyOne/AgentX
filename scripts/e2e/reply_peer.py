"""Pause local protocol peers while the browser verifies an unfinished turn."""

import time
from pathlib import Path


def wait_for_browser(kind):
    marker = Path.home() / ("release-" + kind)
    deadline = time.monotonic() + 25
    while not marker.exists():
        if time.monotonic() > deadline:
            raise TimeoutError("No browser acknowledgement for " + kind)
        time.sleep(0.05)
