"""Five-minute, credential-free tour of the Neural SDK using synthetic responses."""
import io
import json
from email.message import Message
from urllib.error import HTTPError
from unittest.mock import patch

from glorifier_neural_client import GlorifierAPIError, GlorifierNeuralClient

_ORIGIN = "https://offline.example.invalid"
_FIXTURE_TOKEN = "offline-demo-not-a-credential"


class FixtureResponse(io.BytesIO):
    status = 200

    def __init__(self, body: bytes) -> None:
        super().__init__(body)
        self.headers = Message()


def run_demo() -> None:
    """Exercise the actual client without a network connection or real service."""
    task = {
        "task": "Inspect a fictional service status",
        "purpose": "general",
        "require_approval": True,
        "action_class": "read_only",
    }
    print("[SIMULATION] All responses below are local fixtures; no live execution.")

    def fixture_transport(request, *, timeout):
        # Any unexpected request is rejected here, never forwarded to a network.
        if request.full_url == _ORIGIN + "/api/neural/health":
            if request.get_method() != "GET" or request.has_header("Authorization"):
                raise RuntimeError("Unexpected health request")
            return FixtureResponse(b'{"status":"ok"}')
        if request.full_url == _ORIGIN + "/api/neural/ready":
            if request.get_method() != "GET" or request.has_header("Authorization"):
                raise RuntimeError("Unexpected readiness request")
            raise HTTPError(request.full_url, 503, "Fixture unavailable", {},
                            io.BytesIO(b'{"code":"NOT_READY","message":"Fixture unavailable"}'))
        if request.full_url == _ORIGIN + "/api/neural/v1/tasks":
            if (request.get_method() != "POST"
                    or request.get_header("Authorization") != "Bearer " + _FIXTURE_TOKEN
                    or request.data is None or json.loads(request.data) != task):
                raise RuntimeError("Unexpected task request")
            return FixtureResponse(
                b'{"status":"NOT VERIFIED","message":"Fixture: approval required"}'
            )
        raise RuntimeError("Unexpected offline demo route")

    with patch("glorifier_neural_client.urlopen", side_effect=fixture_transport) as transport:
        client = GlorifierNeuralClient(_ORIGIN, token=_FIXTURE_TOKEN)
        print("Health fixture:", client.health()["status"])
        try:
            client.ready()
        except GlorifierAPIError as exc:
            if exc.status != 503:
                raise
            print("Readiness fixture: HTTP 503 correctly reported")
        else:
            raise RuntimeError("Readiness failure was not reported")

        try:
            GlorifierNeuralClient(_ORIGIN).submit_task(task)
        except ValueError:
            print("Missing token: task refused locally")
        else:
            raise RuntimeError("A token-free task was not refused")

        result = client.submit_task(task)
        print("Simulated task:", result["status"], "-", result["message"])
        if transport.call_count != 3:
            raise RuntimeError("Unexpected number of fixture calls")
    print("Offline demo complete. No inference, deployment or live authorization occurred.")


if __name__ == "__main__":
    run_demo()
