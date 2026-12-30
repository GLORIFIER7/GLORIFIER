import http.client
import importlib.util
import os
import select
import signal
import subprocess
import sys
import textwrap
import time
import tempfile
import unittest
from unittest import mock
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("glorifier_linux_host_agent", Path(__file__).with_name("agent.py"))
AGENT = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(AGENT)


class LinuxHostAgentTests(unittest.TestCase):
    def test_api_origin_requires_exact_https_origin(self):
        self.assertEqual(AGENT.validate_api_origin("https://example.org/"), "https://example.org")
        for invalid in (
            "http://example.org",
            "https://user:pass@example.org",
            "https://example.org/path",
            "https://example.org?token=secret",
            "https://example.org:8443",
        ):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValueError):
                    AGENT.validate_api_origin(invalid)

    def test_agent_refuses_invalid_runtime_ids_and_tokens(self):
        with self.assertRaises(ValueError):
            AGENT.LinuxHostAgentClient("https://example.org", "../../etc/passwd", "a" * 43)
        with self.assertRaises(ValueError):
            AGENT.LinuxHostAgentClient("https://example.org", "linux-123e4567-e89b-42d3-a456-426614174000", "short")

    def test_only_fixed_read_only_diagnostics_are_executable(self):
        self.assertEqual(
            set(AGENT.execute_action("disk.info")),
            {"mount", "totalBytes", "usedBytes", "freeBytes"},
        )
        self.assertEqual(
            set(AGENT.execute_action("memory.info")),
            {"totalKb", "availableKb", "usedKb"},
        )
        self.assertEqual(
            set(AGENT.execute_action("host.info")),
            {"hostname", "distribution", "kernelRelease", "architecture", "pythonVersion", "agentVersion"},
        )
        for unsafe in ("shell.exec", "sudo", "python -c", "systemctl restart ssh", "*", "", None, 0, True, [], {}):
            with self.subTest(unsafe=unsafe):
                with self.assertRaises(ValueError):
                    AGENT.execute_action(unsafe)

    def test_heartbeat_and_host_diagnostic_share_canonical_truncated_facts(self):
        client = AGENT.LinuxHostAgentClient.__new__(AGENT.LinuxHostAgentClient)
        client.runtime_path = "fixture"
        client._post = mock.Mock(side_effect=lambda _path, body: body)
        with mock.patch.object(AGENT, "read_os_release", return_value="A" * 79 + " Linux"):
            heartbeat = client.heartbeat()
            result = AGENT.execute_action("host.info")
        self.assertEqual(heartbeat, result)
        self.assertEqual(result["distribution"], "A" * 79)

    def test_inconsistent_memory_facts_are_reported_as_probe_failure(self):
        client = mock.Mock()
        client.claim_task.return_value = {"taskId": "fixture", "action": "memory.info", "leaseToken": "fixture"}
        with mock.patch.object(AGENT.Path, "read_text", return_value="MemTotal: 100 kB\nMemAvailable: 101 kB\n"):
            self.assertEqual(AGENT.run_once(client), (True, False))
        client.submit_result.assert_called_once_with("fixture", "fixture", {"status": "failed", "errorCode": "probe_failed"})

    def test_run_once_reports_diagnostic_failure_after_persisting_receipt(self):
        task_id = "linux-task-123e4567-e89b-42d3-a456-426614174000"

        class FakeClient:
            submitted = None

            def heartbeat(self):
                return {"ok": True}

            def claim_task(self):
                return {"taskId": task_id, "action": "memory.info", "leaseToken": "b" * 43}

            def submit_result(self, submitted_task_id, lease_token, result):
                self.submitted = (submitted_task_id, lease_token, result)
                return {"ok": True}

        client = FakeClient()
        original_execute_action = AGENT.execute_action
        try:
            def fail_probe(_action):
                raise AGENT.AgentError("controlled test failure")
            AGENT.execute_action = fail_probe
            processed, succeeded = AGENT.run_once(client)
        finally:
            AGENT.execute_action = original_execute_action

        self.assertTrue(processed)
        self.assertFalse(succeeded)
        self.assertEqual(client.submitted[0], task_id)
        self.assertEqual(client.submitted[1], "b" * 43)
        self.assertEqual(client.submitted[2], {"status": "failed", "errorCode": "probe_failed"})

    def test_one_shot_main_returns_nonzero_when_transport_fails(self):
        class FakeClient:
            def __init__(self, *_args, **_kwargs):
                pass

        with mock.patch.dict(
            AGENT.os.environ,
            {
                "GLORIFIER_API_ORIGIN": "https://example.org",
                "GLORIFIER_LINUX_RUNTIME_ID": "linux-123e4567-e89b-42d3-a456-426614174000",
                "GLORIFIER_LINUX_AGENT_TOKEN": "a" * 43,
            },
        ), mock.patch.object(AGENT, "LinuxHostAgentClient", FakeClient), \
           mock.patch.object(AGENT, "run_once", side_effect=AGENT.AgentError("offline")), \
           mock.patch.object(AGENT.sys, "argv", ["agent.py", "--once"]), \
           mock.patch("builtins.print"):
            self.assertEqual(AGENT.main(), 1)

    def test_truncated_transport_response_becomes_a_bounded_agent_error(self):
        client = AGENT.LinuxHostAgentClient.__new__(AGENT.LinuxHostAgentClient)
        client.api_origin = "https://example.org"
        client.runtime_path = "linux-123e4567-e89b-42d3-a456-426614174000"
        client.token = "a" * 43
        client.timeout = 8
        client.opener = mock.MagicMock()
        response = client.opener.open.return_value.__enter__.return_value
        response.read.side_effect = http.client.IncompleteRead(b'{"ok":', 5)

        with self.assertRaisesRegex(AGENT.AgentError, "^GLORIFIER response was incomplete$"):
            client.heartbeat()
        response.read.assert_called_once_with(AGENT.MAX_RESPONSE_BYTES + 1)
        client.opener.open.assert_called_once()

    def test_http_protocol_failure_becomes_a_bounded_agent_error(self):
        client = AGENT.LinuxHostAgentClient.__new__(AGENT.LinuxHostAgentClient)
        client.api_origin = "https://example.org"
        client.runtime_path = "linux-123e4567-e89b-42d3-a456-426614174000"
        client.token = "a" * 43
        client.timeout = 8
        client.opener = mock.MagicMock()
        client.opener.open.side_effect = http.client.BadStatusLine("synthetic test detail")

        with self.assertRaisesRegex(AGENT.AgentError, "^GLORIFIER response could not be read$"):
            client.heartbeat()
        client.opener.open.assert_called_once()

    def run_shutdown_fixture(self, phase, *, once=False, stop_signal=signal.SIGTERM, parent_delay=0):
        script = textwrap.dedent("""
            import importlib.util, sys, time
            spec = importlib.util.spec_from_file_location("agent_under_test", sys.argv[1])
            agent = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(agent)
            phase, mode = sys.argv[2:]
            agent.SHUTDOWN_GRACE_SECONDS = 1
            def wait_for_stop():
                while not is_stopping():
                    time.sleep(0.01)
            run_once = agent.run_once
            def run_with_stop_observer(client, stopping):
                global is_stopping
                is_stopping = stopping
                return run_once(client, stopping)
            agent.run_once = run_with_stop_observer
            class Client:
                def __init__(self, *_): pass
                def heartbeat(self):
                    if phase == "heartbeat":
                        print("ready", flush=True)
                        wait_for_stop()
                        raise agent.AgentError("interrupted response")
                def claim_task(self):
                    print("claim", flush=True)
                    if phase == "idle":
                        print("ready", flush=True)
                        return None
                    if phase == "claim":
                        print("ready", flush=True)
                        wait_for_stop()
                    return {"taskId": "fixture-task", "action": "host.info", "leaseToken": "fixture"}
                def submit_result(self, *_):
                    print("receipt", flush=True)
                    if phase in ("receipt", "stuck"):
                        print("ready", flush=True)
                        if phase == "stuck":
                            time.sleep(60)
                        wait_for_stop()
                        raise agent.AgentError("receipt outcome ambiguous")
            def execute(_):
                print("execute", flush=True)
                if phase == "execute":
                    print("ready", flush=True)
                    wait_for_stop()
                return {}
            agent.LinuxHostAgentClient = Client
            agent.execute_action = execute
            sys.argv = ["agent.py"] + (["--once"] if mode == "once" else [])
            sys.exit(agent.main())
        """)
        path = str(Path(__file__).with_name("agent.py"))
        with subprocess.Popen(
            [sys.executable, "-c", script, path, phase, "once" if once else "poll"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as child:
            try:
                if stop_signal is None:
                    output, _ = child.communicate(timeout=3)
                    return child.returncode, output.decode().splitlines()
                # Use a descriptor read without buffering so the ready line
                # cannot get stuck behind earlier output in a text buffer.
                import os
                deadline = time.monotonic() + 3
                output = b""
                while b"ready\n" not in output:
                    remaining = deadline - time.monotonic()
                    self.assertGreater(remaining, 0)
                    self.assertTrue(select.select([child.stdout], [], [], remaining)[0])
                    chunk = os.read(child.stdout.fileno(), 4096)
                    self.assertTrue(chunk)
                    output += chunk
                if parent_delay:
                    time.sleep(parent_delay)
                child.send_signal(stop_signal)
                tail, _ = child.communicate(timeout=3)
                return child.returncode, (output + tail).decode().splitlines()
            finally:
                if child.poll() is None:
                    child.kill()
                    child.communicate()

    def test_shutdown_stops_while_idle_or_interrupted_during_heartbeat(self):
        for phase, claims in (("idle", 1), ("heartbeat", 0), ("claim", 1)):
            with self.subTest(phase=phase):
                status, log = self.run_shutdown_fixture(phase)
                self.assertEqual(status, 0)
                self.assertEqual(log.count("claim"), claims)
                self.assertNotIn("execute", log)
                self.assertNotIn("receipt", log)

    def test_shutdown_allows_one_receipt_for_running_probe_or_pending_submission(self):
        for phase in ("execute", "receipt"):
            with self.subTest(phase=phase):
                status, log = self.run_shutdown_fixture(phase)
                self.assertEqual(status, 0)
                for event in ("claim", "execute", "receipt"):
                    self.assertEqual(log.count(event), 1)

    def test_shutdown_enforces_one_deadline_on_a_stuck_receipt(self):
        status, log = self.run_shutdown_fixture("stuck")
        self.assertEqual(status, -signal.SIGALRM)
        for event in ("claim", "execute", "receipt"):
            self.assertEqual(log.count(event), 1)

    def assert_shutdown_deadline_includes_flushing_a_full_output_pipe(self, *, once):
        script = textwrap.dedent("""
            import importlib.util, sys, time
            spec = importlib.util.spec_from_file_location("agent_under_test", sys.argv[1])
            agent = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(agent)
            agent.SHUTDOWN_GRACE_SECONDS = 1
            class Client:
                def __init__(self, *_): pass
                def heartbeat(self): pass
                def claim_task(self):
                    return {"taskId": "fixture-task", "action": "host.info", "leaseToken": "fixture"}
                def submit_result(self, *_):
                    print("receipt started", file=sys.stderr, flush=True)
                    while not is_stopping():
                        time.sleep(0.01)
                    print("receipt completed", file=sys.stderr, flush=True)
            run_once = agent.run_once
            def run_with_stop_observer(client, stopping):
                global is_stopping
                is_stopping = stopping
                return run_once(client, stopping)
            agent.run_once = run_with_stop_observer
            agent.LinuxHostAgentClient = Client
            agent.execute_action = lambda _: {}
            sys.argv = ["agent.py"] + (["--once"] if sys.argv[2] == "once" else [])
            sys.exit(agent.main())
        """)
        path = str(Path(__file__).with_name("agent.py"))
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, "rb"), os.fdopen(write_fd, "wb", buffering=0) as output:
            os.set_blocking(output.fileno(), False)
            for payload in (b"x" * 4096, b"x"):
                try:
                    while True:
                        os.write(output.fileno(), payload)
                except BlockingIOError:
                    pass
            os.set_blocking(output.fileno(), True)
            with subprocess.Popen(
                [sys.executable, "-c", script, path, "once" if once else "poll"],
                stdout=output, stderr=subprocess.PIPE,
                env={"PYTHONUNBUFFERED": ""},
            ) as child:
                try:
                    self.assertTrue(select.select([child.stderr], [], [], 3)[0])
                    self.assertEqual(child.stderr.readline(), b"receipt started\n")
                    child.send_signal(signal.SIGTERM)
                    self.assertEqual(child.wait(timeout=3), -signal.SIGALRM)
                    self.assertEqual(child.stderr.read(), b"receipt completed\n")
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait()

    def test_shutdown_deadline_includes_flushing_a_full_output_pipe(self):
        self.assert_shutdown_deadline_includes_flushing_a_full_output_pipe(once=False)

    def test_once_completes_exactly_one_execution_with_or_without_stop(self):
        for phase, stop_signal in (
            ("normal", None),
            ("execute", signal.SIGTERM),
            ("execute", signal.SIGINT),
        ):
            with self.subTest(stop_signal=stop_signal):
                status, log = self.run_shutdown_fixture(phase, once=True, stop_signal=stop_signal)
                self.assertEqual(status, 0)
                self.assertEqual(
                    [line for line in log if line != "ready"],
                    ["claim", "execute", "receipt", "Completed one approved read-only diagnostic task."],
                )

    def test_once_cancellation_during_claim_prevents_execution(self):
        status, log = self.run_shutdown_fixture("claim", once=True)
        self.assertEqual(status, 0)
        self.assertEqual(log, ["claim", "ready"])

    def test_once_does_not_retry_ambiguous_or_stuck_receipts(self):
        for phase, expected_status in (("receipt", 1), ("stuck", -signal.SIGALRM)):
            with self.subTest(phase=phase):
                status, log = self.run_shutdown_fixture(phase, once=True)
                self.assertEqual(status, expected_status)
                self.assertEqual(log, ["claim", "execute", "receipt", "ready"])

    def test_once_deadline_includes_flushing_a_full_output_pipe(self):
        self.assert_shutdown_deadline_includes_flushing_a_full_output_pipe(once=True)

    def test_review_claim_cancellation_survives_delayed_parent(self):
        status, log = self.run_shutdown_fixture("claim", once=True, parent_delay=0.4)
        self.assertEqual(status, 0)
        self.assertEqual(log, ["claim", "ready"])

    def test_review_shutdown_deadline_survives_blocked_native_wait(self):
        script = textwrap.dedent("""
            import importlib.util, os, signal, sys
            spec = importlib.util.spec_from_file_location("agent_under_test", sys.argv[1])
            agent = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(agent)
            agent.SHUTDOWN_GRACE_SECONDS = 1
            class Client:
                def __init__(self, *_): pass
                def heartbeat(self):
                    # Model a native wait that cannot return to a Python callback.
                    signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
                    blocked, keep_open = os.pipe()
                    print("blocked", flush=True)
                    os.read(blocked, 1)
                def claim_task(self):
                    print("claim", flush=True)
                    return None
            agent.LinuxHostAgentClient = Client
            sys.argv = ["agent.py"] + (["--once"] if sys.argv[2] == "once" else [])
            sys.exit(agent.main())
        """)
        path = str(Path(__file__).with_name("agent.py"))
        for mode in ("once", "poll"):
            with self.subTest(mode=mode):
                with subprocess.Popen(
                    [sys.executable, "-c", script, path, mode],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                ) as child:
                    try:
                        self.assertTrue(select.select([child.stdout], [], [], 3)[0])
                        self.assertEqual(child.stdout.readline(), b"blocked\n")
                        child.send_signal(signal.SIGTERM)
                        self.assertEqual(child.wait(timeout=2.5), -signal.SIGALRM)
                        self.assertEqual(child.stdout.read(), b"")
                    finally:
                        if child.poll() is None:
                            child.kill()
                            child.wait()

    def test_claim_rejects_missing_or_malformed_lease_token(self):
        client = AGENT.LinuxHostAgentClient.__new__(AGENT.LinuxHostAgentClient)
        client.runtime_path = "linux-123e4567-e89b-42d3-a456-426614174000"
        client._post = lambda _path, _payload: {
            "task": {
                "taskId": "linux-task-123e4567-e89b-42d3-a456-426614174000",
                "action": "host.info",
            }
        }
        with self.assertRaises(AGENT.AgentError):
            client.claim_task()

    def test_result_submission_rejects_malformed_lease_token(self):
        client = AGENT.LinuxHostAgentClient.__new__(AGENT.LinuxHostAgentClient)
        client.runtime_path = "linux-123e4567-e89b-42d3-a456-426614174000"
        client._post = lambda _path, _payload: {"ok": True}
        with self.assertRaises(ValueError):
            client.submit_result(
                "linux-task-123e4567-e89b-42d3-a456-426614174000",
                "short",
                {"status": "succeeded", "result": {"ok": True}},
            )

    def test_valid_claim_returns_claim_token_and_result_submission_echoes_it(self):
        client = AGENT.LinuxHostAgentClient.__new__(AGENT.LinuxHostAgentClient)
        client.runtime_path = "linux-123e4567-e89b-42d3-a456-426614174000"
        lease_token = "c" * 43
        client._post = lambda _path, _payload: {
            "task": {
                "taskId": "linux-task-123e4567-e89b-42d3-a456-426614174000",
                "action": "host.info",
                "leaseToken": lease_token,
            }
        }
        task = client.claim_task()
        self.assertEqual(task["leaseToken"], lease_token)
        seen = {}
        client._post = lambda path, payload: seen.update({"path": path, "payload": payload}) or {"ok": True}
        client.submit_result(
            task["taskId"],
            task["leaseToken"],
            {"status": "succeeded", "result": {"architecture": "x86_64"}},
        )
        self.assertEqual(seen["payload"]["leaseToken"], lease_token)
        self.assertEqual(seen["payload"]["status"], "succeeded")

    def test_memory_parser_reads_only_expected_numeric_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "meminfo"
            path.write_text("MemTotal: 1000 kB\nMemFree: 400 kB\nMemAvailable: 600 kB\n", encoding="ascii")
            self.assertEqual(
                AGENT.read_memory_info(str(path)),
                {"totalKb": 1000, "availableKb": 600, "usedKb": 400},
            )

    def test_memory_parser_fails_closed_when_fields_are_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "meminfo"
            path.write_text("MemTotal: 1000 kB\n", encoding="ascii")
            with self.assertRaises(AGENT.AgentError):
                AGENT.read_memory_info(str(path))


if __name__ == "__main__":
    unittest.main()
