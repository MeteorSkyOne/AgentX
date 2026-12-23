"""Exercise the compiled updater using a private executable and a loopback-only release fixture."""

import io
import json
import platform
import subprocess
import tarfile
from pathlib import Path

from playwright.sync_api import expect
from ui import api_req, navigate
from update_fixture import github


def replacement(version):
    # A private replacement records how the CLI actually launched it, then exits.
    script = f"""#!/usr/bin/env python3
import json, os, sys
if sys.argv[1:] == ["--version"]:
    print("agentx {version}")
else:
    with open("restart.json", "x") as out:
        json.dump([os.getpid(), os.environ["HOME"], sys.argv[1:]], out)
""".encode()
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        entry = tarfile.TarInfo("agentx")
        entry.size, entry.mode = len(script), 0o755
        tar.addfile(entry, io.BytesIO(script))
    return archive.getvalue()


def run(s):
    tmp = Path(s.tmp_dir)
    binary, backup = tmp / "agentx", tmp / "agentx.old"
    original = binary.stat()
    health = api_req(s.base_url, "/healthz", "")
    current = health["version"]
    # covers[cli]: packages/cli/src/cli.ts packages/kernel/src/http.ts packages/kernel/src/kernel.ts
    assert subprocess.check_output([binary, "--version"], text=True).strip() == f"agentx {current}"
    assert health["buildVersion"].startswith(current + "-")
    path = f"/api/plugins/system-ops/orgs/{s.org_id}/self-update"

    def request(endpoint="", method="GET", body=None):
        return api_req(s.base_url, path + endpoint, s.alice_token, method, body)

    initial = request()
    # covers[api]: packages/kernel/src/kernel.ts plugins/system-ops/src/server/updates.ts
    assert initial["status"]["currentVersion"] == current and initial["settings"]["channel"] == "release"
    assert initial["settings"]["autoEnabled"] is False
    version = f"{int(current.split('.')[0]) + 1}.0.0-dev.12+g0123456789ab"
    arch = {"x86_64": "amd64", "aarch64": "arm64"}.get(platform.machine(), platform.machine())
    name = f"agentx-{platform.system().lower()}-{arch}.tar.gz"
    with github(tmp, "dev", version, name, replacement(version)) as (proxy, fix_checksum):
        request("/settings", "PUT", {**proxy, "channel": "dev"})
        checked = request("/check", "POST")["status"]
        # covers[api]: plugins/system-ops/src/server/updates.ts plugins/system-ops/src/server/self-update.ts
        assert checked["state"] == "update_available" and checked["latestVersion"] == version, checked
        failed = request("/update", "POST")["status"]
        # covers[api]: plugins/system-ops/src/server/self-update-installer.ts
        assert failed["state"] == "error" and "Checksum mismatch" in failed["lastError"], failed
        assert not backup.exists() and s.server_process.poll() is None
        fix_checksum()
        navigate(s.page, "Account settings")
        s.page.get_by_role("tab", name="System & Updates").click()
        card = s.page.get_by_test_id("system-ops-self-card")
        with s.page.expect_response(lambda r: r.url == s.base_url + path + "/update") as response:
            card.get_by_test_id("system-ops-self-update-btn").click()
        updated = response.value.json()["status"]
        # covers[api]: plugins/system-ops/src/server/self-update.ts plugins/system-ops/src/server/self-update-installer.ts
        assert updated["state"] == "updated" and not updated["restartRequired"], updated
        # covers: plugins/system-ops/src/web/SystemOpsView.tsx
        expect(card.get_by_role("status")).to_have_text(f"Installed {version}. AgentX is restarting automatically.")
        s.page.close()
        # covers[cli]: packages/cli/src/index.ts packages/cli/src/cli.ts
        assert s.server_process.wait(timeout=20) == 0
        pid, home, args = json.loads((tmp / "restart.json").read_text())
        command = ["dev", "--no-watch"] if s.mobile else ["start"]
        # covers[cli]: packages/cli/src/index.ts packages/cli/src/dev-cmd.ts
        assert args == [*command, "--port", "0", "--host", "127.0.0.1", "--data-dir", str(tmp)], args
        assert pid == s.server_process.pid and home == str(tmp)
        # covers[api]: packages/kernel/src/kernel.ts packages/plugin-sdk/src/http.ts plugins/system-ops/src/server/routes.ts
        assert updated["latestVersion"] == version and updated["channel"] == "dev"
        assert backup.stat().st_ino == original.st_ino and binary.stat().st_ino != original.st_ino
        assert subprocess.check_output([binary, "--version"], text=True).strip() == f"agentx {version}"
