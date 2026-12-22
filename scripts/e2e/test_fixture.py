"""Exercise navigation barriers without installing a browser in the CI check job."""

import unittest
from unittest.mock import Mock, patch

from fixture import WebKitRequests


class FixtureTest(unittest.TestCase):
    def test_wait_includes_late_imports_and_releases_failed_requests(self):
        page = Mock()
        requests = WebKitRequests(page)
        listeners = dict(call.args for call in page.on.call_args_list)
        api, script = Mock(resource_type="fetch"), Mock(resource_type="script")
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
        requests = WebKitRequests(Mock())
        requests.start(Mock(resource_type="xhr", url="http://localhost/api/queue?token=test"))
        with patch("fixture.time.monotonic", side_effect=[0, 11]), self.assertRaises(AssertionError) as exc:
            requests.wait()
        self.assertIn("/api/queue", str(exc.exception))
        self.assertNotIn("token", str(exc.exception))
