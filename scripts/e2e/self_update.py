"""Exercise the compiled updater using a private executable and a loopback-only release fixture."""

import hashlib
import io
import json
import platform
import ssl
import subprocess
import tarfile
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from ui import api_req


@contextmanager
def github(tmp, version):
    cert, key = tmp / "test.pem", tmp / "test.key"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-subj", "/CN=api.github.com", "-addext", "subjectAltName=DNS:api.github.com",
         "-keyout", key, "-out", cert],
        check=True, capture_output=True,
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    arch = {"x86_64": "amd64", "aarch64": "arm64"}.get(platform.machine(), platform.machine())
    name = f"agentx-{platform.system().lower()}-{arch}.tar.gz"
    # The replacement only needs --version. Never execute a downloaded external program in CI.
    script = f'#!/bin/sh\necho "agentx {version}"\n'.encode()
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        entry = tarfile.TarInfo("agentx")
        entry.size, entry.mode = len(script), 0o755
        tar.addfile(entry, io.BytesIO(script))
    files = {
        "/repos/MeteorSkyOne/AgentX/releases/tags/dev": json.dumps({
            "tag_name": "dev", "name": version, "prerelease": True,
            "assets": [{"name": n, "browser_download_url": "https://api.github.com/" + n}
                       for n in (name, "SHA256SUMS")],
        }).encode(),
        "/" + name: archive.getvalue(),
        "/SHA256SUMS": f"{'0' * 64}  {name}\n".encode(),
    }

    class Handler(BaseHTTPRequestHandler):
        def do_CONNECT(self):
            if self.path != "api.github.com:443":
                return self.send_error(403)
            self.send_response_only(200, "Connection Established")
            self.end_headers()
            with tls.wrap_socket(self.connection, server_side=True) as conn:
                self.connection = conn
                self.rfile, self.wfile = conn.makefile("rb"), conn.makefile("wb")
                self.handle_one_request()

        def do_GET(self):
            if self.path not in files:
                return self.send_error(404)
            payload = files[self.path]
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_):
            pass

    def fix_checksum():
        digest = hashlib.sha256(archive.getvalue()).hexdigest()
        files["/SHA256SUMS"] = f"{digest}  {name}\n".encode()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as proxy:
        worker = threading.Thread(target=proxy.serve_forever, daemon=True)
        worker.start()
        try:
            yield {"proxyUrl": f"http://127.0.0.1:{proxy.server_port}", "proxyCaFile": str(cert)}, fix_checksum
        finally:
            proxy.shutdown()
            worker.join()


def run(s):
    tmp = Path(s.tmp_dir)
    binary, backup = tmp / "agentx", tmp / "agentx.old"
    original = binary.stat()
    health = api_req(s.base_url, "/healthz", "")
    current = health["version"]
    # covers[cli]: packages/cli/src/cli.ts packages/kernel/src/http.ts packages/kernel/src/kernel.ts
    assert subprocess.check_output([binary, "--version"], text=True).strip() == f"agentx {current}"
    assert health["buildVersion"].startswith(current + "-")
    auth = api_req(s.base_url, "/api/core/auth/setup", "", "POST", {
        "username": "admin", "displayName": "Admin", "password": "test-password",
        "orgName": "Updates", "setupToken": s.setup_token,
    })
    path = f'/api/plugins/system-ops/orgs/{auth["org"]["id"]}/self-update'

    def request(endpoint="", method="GET", body=None):
        return api_req(s.base_url, path + endpoint, auth["token"], method, body)

    initial = request()
    # covers[api]: packages/kernel/src/kernel.ts plugins/system-ops/src/server/updates.ts
    assert initial["status"]["currentVersion"] == current and initial["settings"]["channel"] == "release"
    assert initial["settings"]["autoEnabled"] is False
    version = f"{int(current.split('.')[0]) + 1}.0.0-dev.12+g0123456789ab"
    with github(tmp, version) as (proxy, fix_checksum):
        request("/settings", "PUT", {**proxy, "channel": "dev"})
        checked = request("/check", "POST")["status"]
        # covers[api]: plugins/system-ops/src/server/updates.ts plugins/system-ops/src/server/self-update.ts
        assert checked["state"] == "update_available" and checked["latestVersion"] == version, checked
        failed = request("/update", "POST")["status"]
        # covers[api]: plugins/system-ops/src/server/self-update-installer.ts
        assert failed["state"] == "error" and "Checksum mismatch" in failed["lastError"], failed
        assert not backup.exists() and s.server_process.poll() is None
        fix_checksum()
        updated = request("/update", "POST")["status"]
        # covers[api]: plugins/system-ops/src/server/self-update.ts plugins/system-ops/src/server/self-update-installer.ts
        assert updated["state"] == "updated" and updated["restartRequired"], updated
        assert s.server_process.wait(timeout=10) == 75
        # covers[api]: packages/kernel/src/kernel.ts packages/plugin-sdk/src/http.ts plugins/system-ops/src/server/routes.ts
        assert updated["latestVersion"] == version and updated["channel"] == "dev"
        assert backup.stat().st_ino == original.st_ino and binary.stat().st_ino != original.st_ino
        assert subprocess.check_output([binary, "--version"], text=True).strip() == f"agentx {version}"
