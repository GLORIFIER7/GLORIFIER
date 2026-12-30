#!/usr/bin/env python3
"""GLORIFIER Linux Host Agent.

Pulls owner-approved, read-only diagnostic tasks over HTTPS. This agent has no
shell execution, sudo, package installation, file-write, or arbitrary command API.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import platform
import re
import shutil
import signal
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from pathlib import Path
from typing import Any, Callable

AGENT_VERSION = "1.0.0"
ALLOWED_ACTIONS = frozenset({"host.info", "memory.info", "disk.info"})
MAX_RESPONSE_BYTES = 65_536
REQUEST_TIMEOUT_SECONDS = 8
DEFAULT_POLL_SECONDS = 15
SHUTDOWN_GRACE_SECONDS = 12
STOP_SIGNAL_POLL_SECONDS = 0.1


class AgentError(Exception):
    """A bounded transport or protocol error safe to log."""


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


def validate_api_origin(value: str) -> str:
    parsed = urllib.parse.urlsplit(value.strip())
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
        or parsed.port not in (None, 443)
    ):
        raise ValueError("GLORIFIER_API_ORIGIN must be an HTTPS origin without credentials, path, query, or fragment")
    return "https://" + parsed.netloc


def read_os_release(path: str = "/etc/os-release") -> str:
    try:
        lines = Path(path).read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return platform.system().lower()
    values: dict[str, str] = {}
    for line in lines:
        if "=" not in line or line.startswith("#"):
            continue
        key, value = line.split("=", 1)
        if key in ("PRETTY_NAME", "ID", "VERSION_ID"):
            values[key] = value.strip().strip('"').strip("'")
    return values.get("PRETTY_NAME") or "-".join(
        part for part in (values.get("ID"), values.get("VERSION_ID")) if part
    ) or platform.system().lower()


def read_memory_info(path: str = "/proc/meminfo") -> dict[str, int]:
    wanted = {"MemTotal", "MemAvailable"}
    values: dict[str, int] = {}
    try:
        lines = Path(path).read_text(encoding="ascii", errors="replace").splitlines()
    except OSError as exc:
        raise AgentError("memory information is unavailable") from exc
    for line in lines:
        parts = line.split()
        if len(parts) >= 2 and parts[0].rstrip(":") in wanted:
            try:
                values[parts[0].rstrip(":")] = int(parts[1])
            except ValueError:
                continue
    if wanted - values.keys():
        raise AgentError("memory information is incomplete")
    total, available = values["MemTotal"], values["MemAvailable"]
    # The server stores exact safe integers and refuses inconsistent facts.
    if not 0 < total <= 2**53 - 1 or not 0 <= available <= total:
        raise AgentError("memory information is inconsistent")
    return {"totalKb": total, "availableKb": available, "usedKb": total - available}


def host_facts() -> dict[str, str]:
    # Truncation can introduce trailing whitespace. Both payload producers must
    # emit canonical values so the server can hash a receipt without changing it.
    return {
        "agentVersion": AGENT_VERSION,
        "hostname": platform.node().strip()[:128].strip() or "unknown",
        "distribution": read_os_release().strip()[:80].strip(),
        "kernelRelease": platform.release().strip()[:128].strip(),
        "architecture": platform.machine().strip()[:32].strip(),
        "pythonVersion": platform.python_version().strip(),
    }


def execute_action(action: str) -> dict[str, Any]:
    """Execute a fixed diagnostic. Never evaluates caller-supplied command text."""
    if not isinstance(action, str) or action not in ALLOWED_ACTIONS:
        raise ValueError("unsupported Linux host-agent action")
    if action == "host.info":
        return host_facts()
    if action == "memory.info":
        return read_memory_info()
    usage = shutil.disk_usage("/")
    return {
        "mount": "/",
        "totalBytes": int(usage.total),
        "usedBytes": int(usage.used),
        "freeBytes": int(usage.free),
    }


class LinuxHostAgentClient:
    def __init__(self, api_origin: str, runtime_id: str, token: str, timeout: int = REQUEST_TIMEOUT_SECONDS):
        if platform.system() != "Linux":
            raise ValueError("GLORIFIER Linux Host Agent must run on Linux")
        self.api_origin = validate_api_origin(api_origin)
        if not re.fullmatch(r"linux-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", runtime_id):
            raise ValueError("GLORIFIER_LINUX_RUNTIME_ID is invalid")
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            raise ValueError("GLORIFIER_LINUX_AGENT_TOKEN is invalid")
        self.runtime_id = runtime_id
        self.token = token
        self.timeout = timeout
        tls_context = ssl.create_default_context(purpose=ssl.Purpose.SERVER_AUTH)
        tls_context.verify_mode = ssl.CERT_REQUIRED
        tls_context.check_hostname = True
        self.opener = urllib.request.build_opener(
            NoRedirectHandler(),
            urllib.request.HTTPSHandler(context=tls_context),
        )
        self.runtime_path = urllib.parse.quote(runtime_id, safe="")

    def _post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            self.api_origin + path,
            data=body,
            headers={
                "Authorization": "Bearer " + self.token,
                "Accept": "application/json",
                "Content-Type": "application/json",
                "User-Agent": "GLORIFIER-Linux-Host-Agent/" + AGENT_VERSION,
            },
            method="POST",
        )
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                raw = response.read(MAX_RESPONSE_BYTES + 1)
                content_type = response.headers.get("Content-Type", "").lower()
                if len(raw) > MAX_RESPONSE_BYTES:
                    raise AgentError("GLORIFIER response exceeded the size limit")
                if "application/json" not in content_type:
                    raise AgentError("GLORIFIER returned a non-JSON response")
        except urllib.error.HTTPError as exc:
            raise AgentError("GLORIFIER returned HTTP " + str(exc.code)) from None
        except http.client.IncompleteRead:
            raise AgentError("GLORIFIER response was incomplete") from None
        except TimeoutError:
            raise AgentError("GLORIFIER request timed out") from None
        except urllib.error.URLError:
            raise AgentError("GLORIFIER endpoint is unreachable") from None
        except OSError:
            raise AgentError("GLORIFIER request failed") from None
        except http.client.HTTPException:
            raise AgentError("GLORIFIER response could not be read") from None
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise AgentError("GLORIFIER returned invalid JSON") from None
        if not isinstance(data, dict):
            raise AgentError("GLORIFIER returned an invalid response shape")
        return data

    def heartbeat(self) -> dict[str, Any]:
        payload = host_facts()
        return self._post("/api/linux/agent/" + self.runtime_path + "/heartbeat", payload)

    def claim_task(self) -> dict[str, Any] | None:
        response = self._post("/api/linux/agent/" + self.runtime_path + "/tasks/claim", {})
        task = response.get("task")
        if task is None:
            return None
        if not isinstance(task, dict):
            raise AgentError("GLORIFIER returned an invalid task")
        task_id = task.get("taskId")
        action = task.get("action")
        lease_token = task.get("leaseToken")
        if not isinstance(task_id, str) or not re.fullmatch(r"linux-task-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", task_id):
            raise AgentError("GLORIFIER task identifier is invalid")
        if not isinstance(action, str) or action not in ALLOWED_ACTIONS:
            raise AgentError("GLORIFIER offered an unsupported action")
        if not isinstance(lease_token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", lease_token):
            raise AgentError("GLORIFIER task lease token is invalid")
        return task

    def submit_result(self, task_id: str, lease_token: str, result: dict[str, Any]) -> dict[str, Any]:
        if not re.fullmatch(r"linux-task-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", task_id):
            raise ValueError("task identifier is invalid")
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", lease_token):
            raise ValueError("lease token is invalid")
        return self._post(
            "/api/linux/agent/" + self.runtime_path + "/tasks/" + urllib.parse.quote(task_id, safe="") + "/result",
            {**result, "leaseToken": lease_token},
        )


def run_once(
    client: LinuxHostAgentClient,
    stopping: Callable[[], bool] = lambda: False,
) -> tuple[bool, bool]:
    client.heartbeat()
    if stopping():
        return False, True
    task = client.claim_task()
    if task is None or stopping():
        return False, True
    action = task["action"]
    try:
        result = {"status": "succeeded", "result": execute_action(action)}
    except ValueError:
        result = {"status": "failed", "errorCode": "unsupported_action"}
    except Exception:
        result = {"status": "failed", "errorCode": "probe_failed"}
    client.submit_result(task["taskId"], task["leaseToken"], result)
    return True, result["status"] == "succeeded"


def main() -> int:
    parser = argparse.ArgumentParser(description="Run the GLORIFIER read-only Linux host agent")
    parser.add_argument("--once", action="store_true", help="send one heartbeat and claim at most one task")
    parser.add_argument("--poll-seconds", type=int, default=DEFAULT_POLL_SECONDS)
    args = parser.parse_args()
    if args.poll_seconds < 5 or args.poll_seconds > 300:
        parser.error("--poll-seconds must be between 5 and 300")

    api_origin = os.environ.get("GLORIFIER_API_ORIGIN", "")
    runtime_id = os.environ.get("GLORIFIER_LINUX_RUNTIME_ID", "")
    token = os.environ.get("GLORIFIER_LINUX_AGENT_TOKEN", "")
    try:
        client = LinuxHostAgentClient(api_origin, runtime_id, token)
    except ValueError as exc:
        print("Configuration error: " + str(exc), file=sys.stderr)
        return 2

    stop_requested = False

    def request_stop(_signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        if not stop_requested:
            stop_requested = True
            # A socket timeout is not an overall elapsed deadline. Do not let
            # repeated stop signals extend the single drain window.
            signal.alarm(SHUTDOWN_GRACE_SECONDS)

    def stopping() -> bool:
        return stop_requested

    def run_agent() -> int:
        while not stopping():
            try:
                processed, succeeded = run_once(client, stopping)
                if processed and succeeded:
                    print("Completed one approved read-only diagnostic task.")
                elif processed:
                    print("Approved diagnostic task returned a failure receipt.", file=sys.stderr)
                    if args.once:
                        return 1
            except AgentError as exc:
                print("Agent check failed: " + str(exc), file=sys.stderr)
                if args.once:
                    return 1
            if args.once:
                return 0
            # Observe shutdown promptly without raising inside a network call or
            # re-sending a receipt whose first delivery may already have succeeded.
            next_poll = time.monotonic() + args.poll_seconds
            while not stopping():
                remaining = next_poll - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(0.25, remaining))
        return 0

    stop_signals = (signal.SIGTERM, signal.SIGINT)
    previous_handlers = {
        signal.SIGALRM: signal.signal(signal.SIGALRM, signal.SIG_DFL),
    }
    for sig in stop_signals:
        previous_handlers[sig] = signal.signal(sig, request_stop)

    try:
        # Keep the main thread available to arm the process deadline while the
        # single agent worker can be blocked inside a native resolver call.
        with ThreadPoolExecutor(max_workers=1) as worker:
            # The worker inherits a mask that routes stop signals to main.
            previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, stop_signals)
            try:
                result = worker.submit(run_agent)
            finally:
                signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
            # Python runs signal handlers between bytecodes in the main thread.
            # A stop signal that lands just before an untimed lock wait would
            # stay pending until the worker finished on its own, so the drain
            # deadline was never armed. Wake up briefly to run pending handlers.
            while not wait((result,), timeout=STOP_SIGNAL_POLL_SECONDS, return_when=FIRST_COMPLETED).done:
                pass
            return result.result()
    finally:
        if stop_requested:
            # Interpreter teardown can flush buffered logs to a blocked pipe.
            # Drain them while the existing shutdown deadline is still armed.
            for stream in (sys.stdout, sys.stderr):
                try:
                    if stream is not None and not stream.closed:
                        stream.flush()
                except OSError:
                    pass
            signal.alarm(0)
        for sig, handler in previous_handlers.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    raise SystemExit(main())
