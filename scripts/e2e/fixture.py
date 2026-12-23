"""Each scenario owns a kernel process, database, workspace, and browser profile."""

import os
import re
import shutil
import sqlite3
import subprocess
import time
import urllib.parse
from collections import deque
from contextlib import contextmanager, nullcontext
from pathlib import Path

from ui import BINARY, api_req, wait_until


class BrowserRequests:
    """Track navigation readiness and retain a bounded history for failed scenarios."""

    def __init__(self, page):
        self.page, self.pending, self.started = page, {}, 0
        self.recent = deque(maxlen=8)
        page.on("request", self.start)
        page.on("response", self.response)
        page.on("requestfinished", self.finish)
        page.on("requestfailed", lambda request: self.finish(request, failed=True))

    def start(self, request):
        if request.resource_type in ("script", "fetch", "xhr"):
            self.pending[request] = (time.monotonic(), None)
            self.started += 1

    def response(self, response):
        request = response.request
        if request in self.pending:
            self.pending[request] = (self.pending[request][0], response.status)

    @staticmethod
    def describe(request, start, status):
        # No query strings, request headers or payloads in CI diagnostics.
        path = urllib.parse.urlsplit(request.url).path[:140]
        return f"{request.method} {path} {status} ({time.monotonic() - start:.2f}s)"

    def finish(self, request, failed=False):
        timing = self.pending.pop(request, None)
        if timing:
            start, status = timing
            self.recent.append(self.describe(request, start, "failed" if failed else status))

    def diagnostics(self):
        pending = [self.describe(req, start, "pending") for req, (start, _) in list(self.pending.items())[:6]]
        return "\n".join([*self.recent, *pending])

    def wait(self):
        # networkidle can already have fired before the latest React update.
        # Allow one paint and its effects without assuming a fixed network delay.
        deadline = time.monotonic() + 10
        while (remaining := deadline - time.monotonic()) > 0:
            count = self.started if not self.pending else None
            self.page.wait_for_function(
                "() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))",
                timeout=max(1, int(remaining * 1000)),
            )
            if not self.pending and self.started == count:
                return
        paths = sorted(urllib.parse.urlparse(r.url).path for r in self.pending)
        raise AssertionError(f"Page still loading before navigation, pending requests: {paths}")


@contextmanager
def server(tmp_dir, data_dir, *, environment=None, self_update=None):
    """Start the kernel now and yield a readiness check so the browser can start in parallel."""
    # Port 0 lets the OS allocate the port atomically, including during simultaneous CI runs.
    log = Path(tmp_dir, "kernel.log")
    # Never replace the shared binary used concurrently by other scenarios.
    command = ["dev", "--no-watch"] if self_update == "dev" else ["start"]
    binary = shutil.copy2(BINARY, Path(tmp_dir, "agentx")) if self_update else BINARY
    # Use local protocol peers even when real CLIs and credentials exist on the host.
    bin_dir = Path(tmp_dir, "bin")
    bin_dir.mkdir(exist_ok=True)
    shutil.copyfile(Path(__file__).with_name("reply_peer.py"), bin_dir / "reply_peer.py")
    for name in ("claude", "codex", "pi", "agy"):
        cmd = bin_dir / name
        shutil.copyfile(Path(__file__).with_name(name + "_stub.py"), cmd)
        cmd.chmod(0o700)
    path = str(bin_dir) + os.pathsep + os.environ["PATH"]
    env = environment(bin_dir) if environment else nullcontext({})
    with env as overrides, log.open("w") as out:
        proc = subprocess.Popen(
            [binary, *command, "--port", "0", "--host", "127.0.0.1", "--data-dir", data_dir],
            cwd=tmp_dir,
            env={
                **os.environ,
                **overrides,
                "HOME": tmp_dir,
                "SHELL": "/bin/bash",
                "XDG_CONFIG_HOME": tmp_dir,
                "PATH": path,
                "AGENTX_SCHEDULED_SHELL_ENABLED": "true",
            },
            stdout=out,
            stderr=subprocess.STDOUT,
        )
        deadline = time.monotonic() + 20

        def wait_ready():
            while time.monotonic() < deadline and proc.poll() is None:
                text = log.read_text(errors="replace")
                match = re.search(r"listening on (http://127\.0\.0\.1:\d+)", text)
                if match:
                    token = re.search(r"Initial admin setup token:\s*(\S+)", text)
                    return match[1], token[1] if token else None, proc
                time.sleep(0.03)
            text = re.sub(r"Initial admin setup token:\s*\S+", "[setup token hidden]", log.read_text())
            raise RuntimeError("AgentX failed to start: " + text[-1200:])

        try:
            yield wait_ready
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                code = proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise
        assert code == 0, f"AgentX exited with {code}"


class Session:
    def __init__(self, tmp_dir, base_url, setup_token, browser, mobile, engine):
        self.tmp_dir = tmp_dir
        self.db_path = os.path.join(tmp_dir, "agentx.db")
        self.ws_e2e_dir = self.alice_ws_path = os.path.join(tmp_dir, "ws-e2e")
        os.makedirs(self.ws_e2e_dir)
        self.base_url, self.setup_token = base_url, setup_token
        self.mobile, self.browser = mobile, browser
        self.context_options = dict(
            viewport={"width": 390, "height": 844} if mobile else {"width": 1440, "height": 900},
            is_mobile=mobile,
            has_touch=mobile,
        )
        self.external_requests = []
        self.context = self.new_context(**self.context_options)
        self.engine = engine
        if engine == "chromium":
            self.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=base_url)
        self.page_errors, self.console_errors = [], []
        self.context.add_init_script("""
            const OrigWS = window.WebSocket;
            window.__testSockets = [];
            window.WebSocket = class extends OrigWS {
                constructor(...args) { super(...args); window.__testSockets.push(this); }
            };
        """)
        self.page = self.context.new_page()
        self.page.set_default_timeout(10000)
        self.page.on("crash", lambda _: print(f"{engine} page crashed", flush=True))
        self.page.on("pageerror", lambda err: self.page_errors.append(str(err)))
        self.page.on("console", lambda msg: self.console_errors.append(msg.text) if msg.type == "error" else None)
        self.requests = BrowserRequests(self.page)

    def new_context(self, **options):
        context = self.browser.new_context(**options)
        # Synchronous API/file polling cannot pump Playwright route callbacks.
        # Pass kernel traffic in the driver, including its new port after a restart.
        context.route(re.compile(r"^(?!http://127\.0\.0\.1:[0-9]+/)"), self.offline_route)
        return context

    def offline_route(self, route):
        url = route.request.url
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("data", "blob") and parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
            self.external_requests.append(url)
            route.abort()
            return
        route.continue_()

    def api(self, path, body=None, method=None):
        return api_req(
            self.base_url,
            "/api/core/" + path,
            self.alice_token,
            method or ("POST" if body is not None else "GET"),
            body,
        )

    def seed(self):
        setup = api_req(
            self.base_url,
            "/api/core/auth/setup",
            "",
            "POST",
            {
                "username": "alice",
                "displayName": "Alice",
                "password": "alicepass",
                "orgName": "Alice Org",
                "setupToken": self.setup_token,
            },
        )
        self.alice_token, self.org_id = setup["token"], setup["org"]["id"]
        org = f"orgs/{self.org_id}"
        self.ws_id = self.api(f"{org}/workspaces", {"name": "Repo", "path": self.alice_ws_path})["id"]
        self.project_id = self.api(f"{org}/projects", {"name": "AliceProject", "workspaceId": self.ws_id})["id"]
        self.channel = self.new_channel("alice-secret")
        self.bot1, self.bot2 = [
            self.api(
                f"{org}/agents",
                {"kind": "fake", "name": name, "handle": name.lower(), "configWorkspaceId": self.ws_id},
            )
            for name in ("Bot1", "Bot2")
        ]
        self.dual_ch = self.new_channel("dual-agents", [self.bot1, self.bot2])
        # Use the session token once so logout/reload tests exercise real credential removal.
        self.visit(self.alice_token)

    def visit(self, token):
        self.page.goto(self.base_url + "/healthz")
        self.page.evaluate("token => localStorage.setItem('agentx_v2_token', token)", token)
        self.page.goto(self.base_url, wait_until="domcontentloaded")
        self.page.get_by_label("Message", exact=True).wait_for()
        self.page.wait_for_function("() => window.__testSockets.some(s => s.readyState === 1)")
        if self.engine == "webkit":
            self.requests.wait()

    def reload(self, **options):
        if self.engine == "webkit":
            self.requests.wait()
        self.page.reload(**options)

    def new_channel(self, name, agents=(), kind="text"):
        channel = self.api(f"projects/{self.project_id}/channels", {"name": name, "type": kind})
        if agents:
            self.api(
                f"channels/{channel['id']}/members", {"members": [{"agentId": a["id"]} for a in agents]}, "PUT"
            )
        return channel

    def seed_runs(self):
        path = f"conversations/channel/{self.dual_ch['id']}/messages"
        self.api(path, {"body": "seed metrics and notifications"})
        wait_until(
            lambda: sum(m["senderType"] == "agent" for m in self.api(path)) == 2, desc="two completed fixture runs"
        )

    def seed_bob(self):
        now = int(time.time() * 1000)
        with sqlite3.connect(self.db_path) as db:
            alice_hash = db.execute("SELECT password_hash FROM users WHERE username='alice'").fetchone()[0]
            db.execute(
                "INSERT INTO users (id, username, display_name, password_hash, created_at, updated_at) "
                "VALUES ('usr_bob','bob','Bob',?,?,?)",
                (alice_hash, now, now),
            )
            db.execute(
                "INSERT INTO organizations (id, name, created_at, updated_at) VALUES ('org_bob','Bob Org',?,?)",
                (now, now),
            )
            db.execute(
                "INSERT INTO org_members (org_id, user_id, role, created_at) "
                "VALUES ('org_bob','usr_bob','owner',?)",
                (now,),
            )

    def login_bob(self):
        self.seed_bob()
        return self.api("auth/login", {"username": "bob", "password": "alicepass"})["token"]

    def seed_diagrams(self, title):
        path = f"/api/plugins/diagrams/projects/{self.project_id}/diagrams"

        def diagram(name):
            return api_req(
                self.base_url,
                path,
                self.alice_token,
                "POST",
                {"title": name, "format": "mermaid", "source": "flowchart LR\n  A --> B"},
            )["diagram"]

        self.xss_dgm = diagram("XSS Diagram")
        self.arch_dgm = diagram(title)
        from ui import open_view

        open_view(self.page, "Diagrams")
        self.page.get_by_test_id("diagrams-list").get_by_text(title, exact=True).click()
        self.page.get_by_test_id("diagram-editor-heading").filter(has_text=title).wait_for()

    def check(self):
        assert not self.page_errors, f"Page errors: {self.page_errors}"
        assert not self.console_errors, f"Console errors: {self.console_errors}"
        assert not self.external_requests, f"Unexpected external requests: {self.external_requests}"


def execute(case, device, engine, tmp_dir, artifacts):
    from importlib import import_module

    scenario = import_module(case.module)
    data_dir = scenario.prepare(tmp_dir) if case.setup == "migrated" else tmp_dir
    if case.module in ("extensions", "plugin_lifecycle"):
        from demo_plugins import install

        install(tmp_dir)
    environment = getattr(scenario, "server_environment", None)
    update_mode = None
    if case.module == "self_update":
        update_mode = "dev" if device == "mobile" else "start"
    with server(tmp_dir, data_dir, environment=environment, self_update=update_mode) as wait_ready:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p, getattr(p, engine).launch(headless=True) as browser:
            url, token, proc = wait_ready()
            s = Session(tmp_dir, url, token, browser, device == "mobile", engine)
            s.server_process = proc
            try:
                if case.setup == "standard":
                    s.seed()
                elif case.setup == "dense":
                    from dense import prepare

                    prepare(s)
                scenario.run(s)
                s.check()
            except Exception as exc:
                if details := s.requests.diagnostics():
                    exc.add_note("Recent and pending browser requests:\n" + details)
                if not s.page.is_closed():
                    try:
                        s.page.screenshot(path=str(artifacts / "failure.png"), timeout=3000)
                    except Exception:
                        pass
                raise
