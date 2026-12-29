"""Read a task checkpoint from a memory v2 bundle and say how to go on (stdlib only).

The rules match src/lib/memory/portable-checkpoint.ts, so an agent that only has
Python and an exported bundle can pick up a task that another agent started. A
checkpoint is data: it grants no permission to run anything.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
from typing import Any

from memory_record_v2 import SHA256, read_bundle

FORMAT = "glorifier-checkpoint-v1"
FIELDS = {"contextArchiveSha256", "effects", "format", "goal", "memoryBundleSha256", "next", "taskId"}
EFFECT_FIELDS = {"action", "claim", "evidenceSha256", "id", "state", "target"}
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}\Z")
MAX_CONTENT_BYTES = 8_192
MAX_ENTRIES = 32
NEXT = {"planned": {"planned", "started"}, "started": {"started", "done", "not-applied"},
        "done": {"done"}, "not-applied": {"not-applied"}}


def _text(value: Any) -> bool:
    return (isinstance(value, str) and value != "" and "\0" not in value
            and not any(0xD800 <= ord(char) <= 0xDFFF for char in value)
            and len(value.encode("utf-8")) <= 1_024)


def _matches(value: Any, pattern: re.Pattern[str]) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _effect(value: Any) -> bool:
    if (not isinstance(value, dict) or set(value) != EFFECT_FIELDS or not _matches(value["id"], IDENTIFIER)
            or not _text(value["action"]) or not _text(value["target"])):
        return False
    state, claim, evidence = value["state"], value["claim"], value["evidenceSha256"]
    if state == "planned":
        return claim is None and evidence is None
    if state == "started":
        return _matches(claim, IDENTIFIER) and evidence is None
    return state in ("done", "not-applied") and _matches(claim, IDENTIFIER) and _matches(evidence, SHA256)


def parse_checkpoint(content: str) -> dict[str, Any]:
    value = json.loads(content)
    if (not isinstance(value, dict) or set(value) != FIELDS or value["format"] != FORMAT
            or not _matches(value["taskId"], IDENTIFIER) or not _text(value["goal"])
            or any(value[field] is not None and not _matches(value[field], SHA256)
                   for field in ("contextArchiveSha256", "memoryBundleSha256"))
            or not isinstance(value["next"], list) or len(value["next"]) > MAX_ENTRIES
            or not all(_text(step) for step in value["next"])
            or not isinstance(value["effects"], list) or len(value["effects"]) > MAX_ENTRIES
            or not all(_effect(effect) for effect in value["effects"])
            or len({effect["id"] for effect in value["effects"]}) != len(value["effects"])):
        raise ValueError("invalid checkpoint")
    # Comparing the bytes also refuses repeated fields and other spellings.
    if (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) != content
            or len(content.encode("utf-8")) > MAX_CONTENT_BYTES):
        raise ValueError("invalid checkpoint")
    return value


def check_step(previous: dict[str, Any] | None, following: dict[str, Any]) -> None:
    """An effect never disappears, never changes its meaning, and never becomes runnable again."""
    if previous is not None and (previous["taskId"], previous["goal"]) != (following["taskId"], following["goal"]):
        raise ValueError("invalid checkpoint step")
    later = {effect["id"]: effect for effect in following["effects"]}
    for effect in previous["effects"] if previous is not None else ():
        now = later.pop(effect["id"], None)
        if (now is None or (now["action"], now["target"]) != (effect["action"], effect["target"])
                or now["state"] not in NEXT[effect["state"]]
                or any(effect[field] is not None and now[field] != effect[field] for field in ("claim", "evidenceSha256"))):
            raise ValueError("invalid checkpoint step")
    if any(effect["state"] != "planned" for effect in later.values()):
        raise ValueError("invalid checkpoint step")


def resume(checkpoint: dict[str, Any]) -> dict[str, list[str]]:
    """What a new worker may do. Nothing runs while an earlier action's outcome is unknown."""
    def in_state(*states: str) -> list[str]:
        return [effect["id"] for effect in checkpoint["effects"] if effect["state"] in states]
    reconcile = in_state("started")
    return {"run": [] if reconcile else in_state("planned"), "reconcile": reconcile, "settled": in_state("done", "not-applied")}


def main() -> int:
    parser = argparse.ArgumentParser(description="Show where a task stands and what may run next")
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--subject", required=True)
    parser.add_argument("--task", required=True)
    args = parser.parse_args()
    try:
        current = None
        with args.bundle.open("rb") as stream:
            for record in read_bundle(stream, args.tenant, args.subject):
                if record["memoryKey"] == f"checkpoint.{args.task}":
                    checkpoint = parse_checkpoint(record["content"])
                    if checkpoint["taskId"] != args.task:
                        raise ValueError("checkpoint names another task")
                    if current is None and record["supersedesSha256"] is not None:
                        raise ValueError("the start of this task's history is missing")
                    check_step(current, checkpoint)
                    current = checkpoint
        if current is None:
            raise ValueError("no checkpoint for this task")
    except (OSError, ValueError, RecursionError) as exc:
        print(f"REJECTED: {exc if type(exc) is ValueError else type(exc).__name__}", file=sys.stderr)
        return 2
    print(json.dumps({"taskId": current["taskId"], "goal": current["goal"], "next": current["next"], **resume(current)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
