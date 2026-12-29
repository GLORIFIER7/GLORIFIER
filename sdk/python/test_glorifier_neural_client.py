import io
import json
import unittest
from email.message import Message
from http.client import IncompleteRead
from unittest.mock import patch
from urllib.error import HTTPError

from glorifier_neural_client import GlorifierAPIError, GlorifierNeuralClient, _NoRedirectHandler
from urllib.request import Request


class Response:
    def __init__(self, body, status=200, headers=None):
        self._body = body
        self.status = status
        self.headers = headers

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self, size=-1):
        return self._body if size is None or size < 0 else self._body[:size]


class ClientTests(unittest.TestCase):
    def test_offline_demo_runs_without_real_transport(self):
        from contextlib import redirect_stdout
        from offline_demo import run_demo

        output = io.StringIO()
        # The demo installs its own urlopen fixture. If that patch is removed,
        # the outer urlopen guard rejects the call. If an alternate transport
        # bypasses urlopen, reject opener construction and socket/DNS access.
        with (
            patch("glorifier_neural_client.urlopen", side_effect=AssertionError("unexpected network transport")),
            patch("glorifier_neural_client.build_opener", side_effect=AssertionError("unexpected opener")),
            patch("socket.socket", side_effect=AssertionError("unexpected socket")),
            patch("socket.getaddrinfo", side_effect=AssertionError("unexpected DNS lookup")),
            redirect_stdout(output),
        ):
            run_demo()
        self.assertEqual(output.getvalue().splitlines(), [
            "[SIMULATION] All responses below are local fixtures; no live execution.",
            "Health fixture: ok",
            "Readiness fixture: HTTP 503 correctly reported",
            "Missing token: task refused locally",
            "Simulated task: NOT VERIFIED - Fixture: approval required",
            "Offline demo complete. No inference, deployment or live authorization occurred.",
        ])

    def test_rejects_non_https_or_non_origin_urls(self):
        for url in (
            "http://example.com",
            "https://user:pass@example.com",
            "https://example.com/path",
            "https://example.com/?x=1",
        ):
            with self.subTest(url=url), self.assertRaises(ValueError):
                GlorifierNeuralClient(url)

    def test_health_uses_fixed_route_and_json(self):
        with patch("glorifier_neural_client.urlopen", return_value=Response(b'{"status":"ok"}')) as open_url:
            result = GlorifierNeuralClient("https://api.example.com").health()
        self.assertEqual(result, {"status": "ok"})
        request = open_url.call_args.args[0]
        self.assertEqual(request.full_url, "https://api.example.com/api/neural/health")
        self.assertEqual(request.get_method(), "GET")

    def test_health_and_readiness_never_forward_caller_bearer_token(self):
        with patch(
            "glorifier_neural_client.urlopen",
            side_effect=[
                Response(b'{"status":"ok"}'),
                Response(b'{"status":"ready"}'),
            ],
        ) as open_url:
            client = GlorifierNeuralClient("https://api.example.com", token="sample-token")
            client.health()
            client.ready()

        for call in open_url.call_args_list:
            request = call.args[0]
            self.assertIsNone(
                request.get_header("Authorization"),
                "caller bearer tokens must never be sent to public health/readiness routes",
            )

    def test_transport_rejects_redirects_before_credentials_can_be_forwarded(self):
        handler = _NoRedirectHandler()
        redirected = handler.redirect_request(
            Request("https://api.example.com/api/neural/v1/tasks"),
            io.BytesIO(),
            307,
            "Temporary Redirect",
            {},
            "https://attacker.example/collect",
        )
        self.assertIsNone(redirected)

    def test_task_requires_token_and_forwards_bearer(self):
        with self.assertRaises(ValueError):
            GlorifierNeuralClient("https://api.example.com").submit_task({"action": "read"})
        with patch("glorifier_neural_client.urlopen", return_value=Response(b'{"accepted":true}')) as open_url:
            result = GlorifierNeuralClient("https://api.example.com", token="sample-token").submit_task(
                {"task": "read", "purpose": "general", "require_approval": True, "action_class": "read_only"}
            )
        request = open_url.call_args.args[0]
        self.assertEqual(request.full_url, "https://api.example.com/api/neural/v1/tasks")
        self.assertEqual(request.get_header("Authorization"), "Bearer sample-token")
        self.assertEqual(
            json.loads(request.data.decode("utf-8")),
            {"task": "read", "purpose": "general", "require_approval": True, "action_class": "read_only"},
        )
        self.assertEqual(result, {"accepted": True})

    def test_task_rejects_legacy_action_and_unknown_properties_before_network(self):
        client = GlorifierNeuralClient("https://api.example.com", token="sample-token")
        invalid_payloads = (
            {"action": "read"},
            {"task": "read", "unexpected": "field"},
            {},
        )
        with patch("glorifier_neural_client.urlopen") as open_url:
            for payload in invalid_payloads:
                with self.subTest(payload=payload), self.assertRaises(ValueError):
                    client.submit_task(payload)
            open_url.assert_not_called()

    def test_task_validates_openapi_field_types_and_lengths(self):
        client = GlorifierNeuralClient("https://api.example.com", token="sample-token")
        invalid_payloads = (
            {"task": ""},
            {"task": 123},
            {"task": "read", "purpose": ""},
            {"task": "read", "purpose": "p" * 101},
            {"task": "read", "require_approval": "yes"},
            {"task": "read", "action_class": ""},
            {"task": "read", "action_class": "a" * 65},
            {"task": "read", "purpose": None},
            {"task": "read", "require_approval": None},
            {"task": "read", "action_class": None},
            {"task": "x" * 20_001},
            {"task": "read", 1: "not-a-json-contract-key"},
        )
        with patch("glorifier_neural_client.urlopen") as open_url:
            for payload in invalid_payloads:
                with self.subTest(payload=payload), self.assertRaises(ValueError):
                    client.submit_task(payload)
            open_url.assert_not_called()

    def test_task_enforces_utf8_body_limit_before_network(self):
        client = GlorifierNeuralClient("https://api.example.com", token="sample-token")
        payload = {"task": "😀" * 20_000}
        with patch("glorifier_neural_client.urlopen") as open_url:
            with self.assertRaises(ValueError):
                client.submit_task(payload)
            open_url.assert_not_called()

    def test_response_body_is_bounded(self):
        with patch(
            "glorifier_neural_client.urlopen",
            return_value=Response(b"x" * (1_048_576 + 1)),
        ):
            with self.assertRaisesRegex(GlorifierAPIError, "exceeds the 1 MiB"):
                GlorifierNeuralClient("https://api.example.com").health()

    def test_rejects_non_object_response(self):
        with patch("glorifier_neural_client.urlopen", return_value=Response(b'[]')):
            with self.assertRaises(GlorifierAPIError):
                GlorifierNeuralClient("https://api.example.com").health()

    def test_error_answers_keep_status_and_retry_time(self):
        headers = Message()
        headers["Retry-After"] = "30"
        headers["X-Correlation-ID"] = "4bf92f35-77b3-4da6-a3ce-929d0e0e4736"
        cases = (
            (429, b'{"code":"RATE_LIMITED","error":"try again"}', "RATE_LIMITED", "try again"),
            (502, b"<html>502 Bad Gateway: internal-host-17</html>", None, "GLORIFIER API returned HTTP 502"),
            (503, b"", None, "GLORIFIER API returned HTTP 503"),
            # Valid JSON that is not an object used to escape as an AttributeError.
            (500, b'["unexpected"]', None, "GLORIFIER API returned HTTP 500"),
            (500, b"null", None, "GLORIFIER API returned HTTP 500"),
            (500, b"x" * (1_048_576 + 1), None, "GLORIFIER API error response exceeds the 1 MiB limit"),
        )
        for status, body, code, message in cases:
            error = HTTPError("https://api.example.com", status, "Error", headers, io.BytesIO(body))
            with self.subTest(status=status, body=body[:20]), patch("glorifier_neural_client.urlopen", side_effect=error):
                with self.assertRaises(GlorifierAPIError) as raised:
                    GlorifierNeuralClient("https://api.example.com").ready()
                self.assertEqual((raised.exception.status, raised.exception.code, str(raised.exception)), (status, code, message))
                self.assertEqual(
                    (raised.exception.retry_after, raised.exception.correlation_id),
                    ("30", "4bf92f35-77b3-4da6-a3ce-929d0e0e4736"),
                )

    def test_unreadable_success_response_preserves_metadata(self):
        headers = Message()
        headers["Retry-After"] = "30"
        headers["X-Correlation-ID"] = "fixture-correlation-id"
        for body in (b"<html>private-host</html>", b"[]", b"x" * (1_048_576 + 1)):
            with self.subTest(body=body[:20]), patch(
                "glorifier_neural_client.urlopen", return_value=Response(body, headers=headers)
            ):
                with self.assertRaises(GlorifierAPIError) as raised:
                    GlorifierNeuralClient("https://api.example.com").ready()
                error = raised.exception
                self.assertEqual((error.status, error.retry_after, error.correlation_id),
                                 (200, "30", "fixture-correlation-id"))
                self.assertNotIn("private-host", str(error))
                self.assertIsNone(error.__cause__)

    def test_body_read_failure_preserves_known_response_metadata(self):
        headers = Message()
        headers["Retry-After"] = "30"
        headers["X-Correlation-ID"] = "fixture-correlation-id"

        for failure in (TimeoutError("private-host"), OSError("private-host"),
                        IncompleteRead(b"private-host")):
            for status in (200, 429):
                response = Response(b"", status=status, headers=headers)
                if status == 200:
                    with patch.object(response, "read", side_effect=failure), patch(
                        "glorifier_neural_client.urlopen", return_value=response
                    ):
                        with self.subTest(status=status, failure=type(failure)), self.assertRaises(GlorifierAPIError) as raised:
                            GlorifierNeuralClient("https://api.example.com").ready()
                else:
                    error = HTTPError("https://api.example.com", status, "Error", headers, io.BytesIO())
                    with patch.object(error, "read", side_effect=failure), patch(
                        "glorifier_neural_client.urlopen", side_effect=error
                    ):
                        with self.subTest(status=status, failure=type(failure)), self.assertRaises(GlorifierAPIError) as raised:
                            GlorifierNeuralClient("https://api.example.com").ready()
                self.assertEqual((raised.exception.status, raised.exception.retry_after, raised.exception.correlation_id),
                                 (status, "30", "fixture-correlation-id"))
                self.assertNotIn("private-host", str(raised.exception))
                self.assertIsNone(raised.exception.__cause__)

    def test_no_response_transport_failure_has_no_metadata(self):
        with patch("glorifier_neural_client.urlopen", side_effect=TimeoutError("private-host")):
            with self.assertRaises(GlorifierAPIError) as raised:
                GlorifierNeuralClient("https://api.example.com").ready()
        self.assertEqual((raised.exception.status, raised.exception.retry_after, raised.exception.correlation_id),
                         (None, None, None))

    def test_timeout_is_bounded(self):
        with self.assertRaises(ValueError):
            GlorifierNeuralClient("https://api.example.com", timeout=0)
        with self.assertRaises(ValueError):
            GlorifierNeuralClient("https://api.example.com", timeout=61)


if __name__ == "__main__":
    unittest.main()
