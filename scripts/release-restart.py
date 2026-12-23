"""Upgrade an older build through its HTTP API and verify the replacement serves the same database."""

import json
import os
import re
import secrets
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from e2e.update_fixture import github


def api(base, path, token="", method="GET", body=None):
    headers = {"Content-Type": "application/json", "Authorization": "Bearer " + token}
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data, headers, method=method)
    with urllib.request.urlopen(req, timeout=90) as response:
        return json.load(response)


def ready(proc, log, launches):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        text = log.read_text(errors="replace")
        urls = re.findall(r"listening on (http://127\.0\.0\.1:\d+)\s", text)
        if len(urls) >= launches:
            return urls[launches - 1]
        if proc.poll() is not None and (os.name != "nt" or launches == 1 or proc.returncode != 0):
            break
        time.sleep(0.05)
    redacted = re.sub(r"Initial admin setup token:.*", "[token hidden]", text)
    raise RuntimeError(f"AgentX did not start (launch {launches}): {redacted[-1200:]}")


def verify(tmp, binary, archive, tag, version):
    log = tmp / "server.log"
    setup_token = secrets.token_hex(24)
    channel = "dev" if tag == "dev" else "release"
    with github(tmp, tag, version, archive.name, archive.read_bytes()) as (proxy, fix_checksum), log.open("wb") as out:
        fix_checksum()
        proc = subprocess.Popen(
            [binary, "start", "--host", "127.0.0.1", "--port", "0", "--data-dir", "instance data"],
            cwd=tmp, env={**os.environ, "AGENTX_ADMIN_TOKEN": setup_token},
            stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
        )
        try:
            before = ready(proc, log, 1)
            assert api(before, "/healthz")["version"] != version
            auth = api(before, "/api/core/auth/setup", method="POST", body={
                "username": "admin", "password": secrets.token_hex(16), "displayName": "Admin",
                "orgName": "Smoke", "setupToken": setup_token,
            })
            token = auth["token"]
            path = f'/api/plugins/system-ops/orgs/{auth["org"]["id"]}/self-update'
            initial = api(before, path, token)
            assert initial["settings"]["channel"] == channel
            assert initial["settings"]["autoEnabled"] is False
            api(before, path + "/settings", token, "PUT", {**proxy, "channel": channel})
            result = api(before, path + "/update", token, "POST")["status"]
            assert result["state"] == "updated" and not result["restartRequired"], result
            after = ready(proc, log, 2)
            if os.name == "nt":
                assert proc.wait(timeout=15) == 0
                assert "AgentX restarted with PID " in log.read_text(errors="replace")
            else:
                assert proc.poll() is None, "Expected execve to retain the foreground process"
            assert Path(str(binary) + ".old").is_file()
            assert subprocess.check_output([binary, "--version"], text=True).strip() == f"agentx {version}"
            health = api(after, "/healthz")
            assert health["version"] == version and health["buildVersion"].startswith(version + "-"), health
            with urllib.request.urlopen(after, timeout=10) as response:
                assert b'<script type="module"' in response.read()
            # The original session must still authenticate after shutdown and replacement.
            current = api(after, path + "/check", token, "POST")
            assert current["settings"]["channel"] == channel
            assert current["status"]["currentVersion"] == version
            assert current["status"]["state"] == "up_to_date", current["status"]
            print(f"Automatically restarted into {version}. Verified UI, login and {channel} update channel.")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)
            if os.name == "nt":
                match = re.search(r"AgentX restarted with PID (\d+)", log.read_text(errors="replace"))
                if match:
                    try:
                        os.kill(int(match[1]), signal.SIGTERM)
                    except OSError as error:
                        # An already-exited replacement should not mask the startup failure.
                        if getattr(error, "winerror", None) != 87:
                            raise


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="agentx restart ") as directory:
        verify(Path(directory), Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4])
