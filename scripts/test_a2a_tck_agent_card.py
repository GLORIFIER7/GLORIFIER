"""Exercise the actual staging workflow preflight without external HTTP calls."""

import io
import json
import os
import subprocess
from pathlib import Path
import tempfile
import textwrap
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/a2a-tck-conformance.yml"
HOST = "glorifier-a2a-staging.glorifier.workers.dev"
ORIGIN = f"https://{HOST}"
RPC = ORIGIN + "/api/a2a/v1"
CARD = ORIGIN + "/.well-known/agent-card.json"
JWKS = ORIGIN + "/.well-known/agent-card-jwks.json"
KEY_SHA256 = "b" * 64  # Synthetic pin; the signature itself is checked by the Node verifier tests.
TOKEN = "a" * 64  # Synthetic fixture, never a live credential.
CLIENT_ID = "fixture-client-id"
CLIENT_SECRET = "fixture-client-secret"


def preflight_script():
    step = WORKFLOW.read_text(encoding="utf-8").split("- name: Validate staging origin,", 1)[1]
    source = step.split("python - <<'PY'\n", 1)[1].split("\n          PY\n", 1)[0]
    return compile(textwrap.dedent(source), str(WORKFLOW), "exec")


class AgentCardTests(unittest.TestCase):
    def setUp(self):
        self.card = {
            "supportedInterfaces": [
                {"protocolBinding": "JSONRPC", "protocolVersion": "1.0", "url": RPC}
            ],
            "securitySchemes": {"bearer": {"httpAuthSecurityScheme": {"scheme": "Bearer"}}},
        }
        self.jwks = {"keys": [{"kty": "EC", "crv": "P-256", "kid": "fixture"}]}
        self.calls = []
        self.verifier_inputs = []

    def run_preflight(self, *, overrides=None, redirect=False, card_status=200,
                      missing_status=401, incorrect_status=401, valid_status=200,
                      valid_result=None, card_bytes=None, jwks_status=200, signature_valid=True):
        self.calls = []
        self.verifier_inputs = []
        with tempfile.TemporaryDirectory() as temp_dir:
            output = Path(temp_dir) / "workflow-outputs"
            env = {"SUT_HOST": ORIGIN, "ALLOWED_HOST": HOST, "A2A_TCK_TOKEN": TOKEN,
                   "EXPECTED_STAGING_KEY_SHA256": KEY_SHA256, "PATH": os.environ.get("PATH", ""),
                   "CF_ACCESS_CLIENT_ID": CLIENT_ID, "CF_ACCESS_CLIENT_SECRET": CLIENT_SECRET,
                   "GITHUB_OUTPUT": str(output)}
            env.update(overrides or {})
            def verify(command, *, input, check, timeout, env):
                self.assertEqual(command, ["node", "scripts/a2a-staging-signature-preflight.mjs"])
                self.assertTrue(check)
                self.assertEqual(timeout, 10)
                self.assertEqual(set(env), {"PATH"})
                self.verifier_inputs.append(json.loads(input))
                if not signature_valid:
                    raise subprocess.CalledProcessError(1, command)
                return subprocess.CompletedProcess(command, 0)

            with patch.dict(os.environ, env, clear=True), patch("urllib.request.build_opener") as opener, \
                    patch("subprocess.run", side_effect=verify):
                def respond(request, timeout):
                    self.assertEqual(timeout, 20)
                    headers = {k.lower(): v for k, v in request.header_items()}
                    self.assertEqual(headers.get("cf-access-client-id"), CLIENT_ID)
                    self.assertEqual(headers.get("cf-access-client-secret"), CLIENT_SECRET)
                    auth = headers.get("authorization")
                    self.calls.append((request.get_method(), request.full_url, auth))
                    if request.full_url == CARD:
                        self.assertEqual(request.get_method(), "GET")
                        self.assertIsNone(auth)
                        self.assertIsNone(request.data)
                        if redirect:
                            handler, = opener.call_args.args
                            return handler.redirect_request(request, None, 302, "Found", {}, "https://other.invalid/")
                        status = card_status
                        body = self.card
                    elif request.full_url == JWKS:
                        self.assertEqual(request.get_method(), "GET")
                        self.assertIsNone(auth)
                        self.assertIsNone(request.data)
                        status = jwks_status
                        body = self.jwks
                    else:
                        self.assertEqual(request.full_url, RPC)
                        self.assertEqual(request.get_method(), "POST")
                        self.assertEqual(headers.get("a2a-version"), "1.0")
                        self.assertEqual(headers.get("content-type"), "application/json")
                        self.assertEqual(json.loads(request.data), {"jsonrpc": "2.0", "id": "auth-preflight", "method": "ListTasks", "params": {"pageSize": 1}})
                        expected_auth = {3: None, 4: "Bearer invalid", 5: "Bearer " + TOKEN}
                        self.assertEqual(auth, expected_auth[len(self.calls)])
                        status = {None: missing_status, "Bearer invalid": incorrect_status,
                                  "Bearer " + TOKEN: valid_status}[auth]
                        body = valid_result if valid_result is not None else {
                            "jsonrpc": "2.0", "id": "auth-preflight", "result": {"tasks": []}}
                    if status >= 300:
                        raise HTTPError(request.full_url, status, "fixture error", {}, io.BytesIO(b"{}"))
                    payload = card_bytes if request.full_url == CARD and card_bytes is not None else json.dumps(body).encode()
                    response = io.BytesIO(payload)
                    response.status = status
                    return response

                opener.return_value.open.side_effect = respond
                try:
                    exec(preflight_script(), {})
                except SystemExit:
                    self.assertFalse(output.exists(), "Rejected preflight must not publish a target")
                    raise
                self.assertEqual(output.read_text(), f"sut_host={ORIGIN}\n")
                self.assertEqual(self.verifier_inputs, [{"origin": ORIGIN, "card": self.card, "jwks": self.jwks,
                                                         "expectedKeySha256": KEY_SHA256}])
                self.assertEqual(self.calls, [("GET", CARD, None), ("GET", JWKS, None), ("POST", RPC, None),
                                             ("POST", RPC, "Bearer invalid"), ("POST", RPC, "Bearer " + TOKEN)])

    def test_accepts_http_bearer_case_insensitively(self):
        for spelling in ("Bearer", "bearer", "BEARER"):
            with self.subTest(spelling=spelling):
                self.card["securitySchemes"]["bearer"]["httpAuthSecurityScheme"]["scheme"] = spelling
                self.run_preflight()

    def test_rejects_missing_or_malformed_bearer_scheme(self):
        for schemes in (None, {}, {"bearer": None}, {"bearer": "Bearer"}, {"bearer": {}},
                        {"bearer": {"apiKeySecurityScheme": {}}}, {"bearer": {"httpAuthSecurityScheme": None}},
                        {"bearer": {"httpAuthSecurityScheme": {}}},
                        {"bearer": {"httpAuthSecurityScheme": {"scheme": 1}}},
                        {"bearer": {"httpAuthSecurityScheme": {"scheme": "Basic"}}}):
            with self.subTest(schemes=schemes):
                self.card["securitySchemes"] = schemes
                with self.assertRaisesRegex(SystemExit, "expected bearer security scheme"):
                    self.run_preflight()
                self.assertEqual(len(self.calls), 2)

    def test_rejects_redirect_with_a_bounded_error(self):
        with self.assertRaisesRegex(SystemExit, r"preflight failed: HTTP 302\.$"):
            self.run_preflight(redirect=True)
        self.assertEqual(len(self.calls), 1)

    def test_validates_every_advertised_jsonrpc_interface(self):
        for url in ("https://other.example.org/rpc", ORIGIN + "/rpc", RPC + "?x=1", RPC + "/"):
            with self.subTest(url=url):
                self.card["supportedInterfaces"] = [self.card["supportedInterfaces"][0],
                    {"protocolBinding": "JSONRPC", "protocolVersion": "1.0", "url": url}]
                with self.assertRaisesRegex(SystemExit, "exact staging A2A 1.0 JSONRPC endpoint"):
                    self.run_preflight()
                self.assertEqual(len(self.calls), 2)

    def test_invalid_origins_fail_before_network(self):
        for overrides in ({"ALLOWED_HOST": "other.invalid"}, {"SUT_HOST": "https://other.invalid"},
                          {"SUT_HOST": ORIGIN.replace("https:", "http:")}, {"SUT_HOST": RPC}):
            with self.subTest(overrides=overrides), self.assertRaisesRegex(SystemExit, "authorized|allowlisted staging hostname"):
                self.run_preflight(overrides=overrides)
            self.assertEqual(self.calls, [])

    def test_invalid_credentials_fail_before_network(self):
        for overrides in ({"CF_ACCESS_CLIENT_ID": ""}, {"CF_ACCESS_CLIENT_SECRET": ""},
                          {"CF_ACCESS_CLIENT_SECRET": "bad\nsecret"}, {"A2A_TCK_TOKEN": "short"}):
            with self.subTest(overrides=overrides), self.assertRaisesRegex(SystemExit, "credential"):
                self.run_preflight(overrides=overrides)
            self.assertEqual(self.calls, [])

    def test_agent_card_access_denied(self):
        for status in (401, 403):
            with self.subTest(status=status), self.assertRaisesRegex(SystemExit, f"HTTP {status}"):
                self.run_preflight(card_status=status)
            self.assertEqual(len(self.calls), 1)

    def test_missing_bearer_must_be_rejected(self):
        with self.assertRaisesRegex(SystemExit, "missing bearer must receive HTTP 401"):
            self.run_preflight(missing_status=200)
        self.assertEqual(len(self.calls), 3)

    def test_incorrect_bearer_must_be_rejected(self):
        with self.assertRaisesRegex(SystemExit, "incorrect bearer must receive HTTP 401"):
            self.run_preflight(incorrect_status=200)
        self.assertEqual(len(self.calls), 4)

    def test_valid_bearer_must_succeed(self):
        with self.assertRaisesRegex(SystemExit, "Authenticated ListTasks preflight failed"):
            self.run_preflight(valid_status=401)
        self.assertEqual(len(self.calls), 5)

    def test_rpc_error_or_wrong_id_fails_closed(self):
        for result in ({"jsonrpc": "2.0", "id": "wrong", "result": {}},
                       {"jsonrpc": "2.0", "id": "auth-preflight", "error": {"code": -32603}},
                       {"jsonrpc": "2.0", "id": "auth-preflight", "result": []}):
            with self.subTest(result=result), self.assertRaisesRegex(SystemExit, "Authenticated ListTasks preflight failed"):
                self.run_preflight(valid_result=result)
            self.assertEqual(len(self.calls), 5)

    def test_bad_or_oversized_card_fails_closed(self):
        for body, message in ((b"not-json", "not valid JSON"), (b"x" * (256 * 1024 + 1), "exceeds 256 KiB")):
            with self.subTest(message=message), self.assertRaisesRegex(SystemExit, message):
                self.run_preflight(card_bytes=body)
            self.assertEqual(len(self.calls), 1)

    def test_missing_or_malformed_key_pin_fails_before_network(self):
        for pin in ("", "B" * 64, "b" * 63, "g" * 64, KEY_SHA256 + "\n"):
            with self.subTest(pin=pin), self.assertRaisesRegex(SystemExit, "pinned staging key fingerprint"):
                self.run_preflight(overrides={"EXPECTED_STAGING_KEY_SHA256": pin})
            self.assertEqual(self.calls, [])
            self.assertEqual(self.verifier_inputs, [])

    def test_jwks_failure_stops_before_signature_check(self):
        for status in (401, 404):
            with self.subTest(status=status), self.assertRaisesRegex(SystemExit, f"Staging JWKS preflight failed: HTTP {status}"):
                self.run_preflight(jwks_status=status)
            self.assertEqual(len(self.calls), 2)
            self.assertEqual(self.verifier_inputs, [])

    def test_signature_rejection_stops_before_any_rpc(self):
        with self.assertRaisesRegex(SystemExit, r"Staging Agent Card signature preflight failed\.$"):
            self.run_preflight(signature_valid=False)
        self.assertEqual(self.calls, [("GET", CARD, None), ("GET", JWKS, None)])
        self.assertEqual(len(self.verifier_inputs), 1)
