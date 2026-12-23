"""Exercise process cleanup, request handling and navigation without an installed browser."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fixture import BrowserRequests, Session, server


class FixtureTest(unittest.TestCase):
    @patch("fixture.subprocess.Popen")
    def test_server_can_become_ready_while_the_browser_starts(self, start):
        proc = start.return_value
        proc.poll.return_value = None
        proc.wait.return_value = 0
        with tempfile.TemporaryDirectory() as tmp, server(tmp, tmp) as wait_ready:
            start.assert_called_once()
            proc.poll.assert_not_called()
            Path(tmp, "kernel.log").write_text(
                "Initial admin setup token: example\nlistening on http://127.0.0.1:4512\n"
            )
            self.assertEqual(wait_ready(), ("http://127.0.0.1:4512", "example", proc))
            proc.terminate.assert_not_called()
        proc.terminate.assert_called_once()
        proc.wait.assert_called_once()

    @patch("fixture.subprocess.Popen")
    def test_server_deadline_includes_browser_startup(self, start):
        proc = start.return_value
        proc.poll.return_value = None
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch("fixture.time.monotonic", side_effect=[0, 21]),
            self.assertRaisesRegex(RuntimeError, "AgentX failed to start") as error,
            server(tmp, tmp) as wait_ready,
        ):
            Path(tmp, "kernel.log").write_text("Initial admin setup token: secret-value\nSQLite busy")
            wait_ready()
        proc.terminate.assert_called_once()
        proc.wait.assert_called_once()
        self.assertNotIn("secret-value", str(error.exception))
        self.assertIn("SQLite busy", str(error.exception))

    @patch("fixture.subprocess.Popen")
    def test_browser_failure_stops_server_before_readiness_check(self, start):
        proc = start.return_value
        proc.poll.return_value = None
        with tempfile.TemporaryDirectory() as tmp, self.assertRaisesRegex(RuntimeError, "browser failed"):
            with server(tmp, tmp):
                raise RuntimeError("browser failed")
        proc.terminate.assert_called_once()
        proc.wait.assert_called_once()

    def test_local_requests_never_wait_on_the_python_route_handler(self):
        origin = "http://127.0.0.1:4512"
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        session = Session(tmp, origin, "setup", Mock(), True, "chromium")
        pattern, handle = session.context.route.call_args.args
        for path in ["/", "/assets/index.js", "/api/plugins/scheduled-tasks/tasks/1/run"]:
            self.assertIsNone(pattern.search(origin + path))
        # A restart during recovery can allocate a new local port.
        self.assertIsNone(pattern.search("http://127.0.0.1:45123/"))

        for url in ["https://cdn.invalid/logo", origin + "@cdn.invalid/x", "http://127x0x0x1:4512/"]:
            self.assertIsNotNone(pattern.search(url))
            route = Mock()
            route.request.url = url
            handle(route)
            route.abort.assert_called_once()
            route.continue_.assert_not_called()
            self.assertIn(url, session.external_requests)

        localhost = Mock()
        localhost.request.url = "http://localhost:4512/"
        self.assertIsNotNone(pattern.search(localhost.request.url))
        handle(localhost)
        localhost.continue_.assert_called_once()

    def test_wait_includes_late_imports_and_releases_failed_requests(self):
        page = Mock()
        requests = BrowserRequests(page)
        listeners = dict(call.args for call in page.on.call_args_list)
        api = Mock(resource_type="fetch", method="GET", url="http://localhost/api")
        script = Mock(resource_type="script", method="GET", url="http://localhost/main.js")
        listeners["request"](Mock(resource_type="websocket"))
        listeners["request"](api)

        def frame(*args, **kwargs):
            if page.wait_for_function.call_count == 1:
                listeners["requestfinished"](api)
            elif page.wait_for_function.call_count == 2:
                # This starts and finishes during a frame with an empty pending set.
                listeners["request"](script)
                listeners["requestfailed"](script)

        page.wait_for_function.side_effect = frame
        requests.wait()
        self.assertEqual(page.wait_for_function.call_count, 3)

    def test_timeout_names_unfinished_requests_without_query_parameters(self):
        requests = BrowserRequests(Mock())
        requests.start(Mock(resource_type="xhr", url="http://localhost/api/queue?token=test"))
        with patch("fixture.time.monotonic", side_effect=[0, 11]), self.assertRaises(AssertionError) as exc:
            requests.wait()
        self.assertIn("/api/queue", str(exc.exception))
        self.assertNotIn("token", str(exc.exception))

    def test_browser_diagnostics_show_slow_and_failed_requests_without_query_strings(self):
        page = Mock()
        requests = BrowserRequests(page)
        events = dict(call.args for call in page.on.call_args_list)
        for i in range(10):
            req = Mock(resource_type="xhr", method="GET", url=f"http://localhost/api/{i}?token=hidden")
            events["request"](req)
            events["response"](Mock(request=req, status=409))
            events["requestfinished"](req)
        for state in ("broken", "slow"):
            req = Mock(resource_type="fetch", method="POST", url=f"http://localhost/{state}?token=hidden")
            events["request"](req)
            if state == "broken":
                events["requestfailed"](req)
        log = requests.diagnostics()
        self.assertIn("GET /api/9 409", log)
        self.assertIn("POST /broken failed", log)
        self.assertIn("POST /slow pending", log)
        self.assertNotIn("hidden", log)
        self.assertNotIn("/api/0", log)
