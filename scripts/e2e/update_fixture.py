"""Isolated GitHub release responses for browser and packaged self-update checks."""

import hashlib
import json
import ssl
import subprocess
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote


@contextmanager
def github(tmp, tag, version, name, archive):
    cert, key = tmp / "test.pem", tmp / "test.key"
    config = tmp / "openssl.cnf"
    config.write_text(
        "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n"
        "[dn]\nCN=api.github.com\n[ext]\nsubjectAltName=DNS:api.github.com\n"
    )
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-config", config, "-keyout", key, "-out", cert],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    digest = hashlib.sha256(archive).hexdigest()
    payload = json.dumps({
        "tag_name": tag, "name": version, "prerelease": tag == "dev",
        "assets": [{"name": name, "browser_download_url": "https://api.github.com/" + name,
                    "digest": "sha256:" + digest},
                   {"name": "SHA256SUMS", "browser_download_url": "https://api.github.com/SHA256SUMS"}],
    }).encode()
    prefix = "/repos/MeteorSkyOne/AgentX/releases/"
    files = {
        prefix + "tags/" + quote(tag, safe="!~*'()"): payload,
        "/" + name: archive,
        "/SHA256SUMS": f"{'0' * 64}  {name}\n".encode(),
    }
    if tag != "dev":
        files[prefix + "latest"] = payload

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
        files["/SHA256SUMS"] = f"{digest}  {name}\n".encode()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as proxy:
        worker = threading.Thread(target=proxy.serve_forever, daemon=True)
        worker.start()
        try:
            yield {"proxyUrl": f"http://127.0.0.1:{proxy.server_port}", "proxyCaFile": str(cert)}, fix_checksum
        finally:
            proxy.shutdown()
            worker.join()
