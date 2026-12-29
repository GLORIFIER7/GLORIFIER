"""Time the four memory v2 readers on the same bytes, to decide if a move to Rust pays off.

Synthetic data only, no network, no database server. Needs `make -C native/memory`
and `cargo build --release --locked -p glorifier-memory` in native/ first. Results
hold for one machine; compare the rows of one run, not runs of two machines.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import random
import statistics
import subprocess
import sys
import tempfile
import time

import memory_record_v2 as v2

ROOT = Path(__file__).resolve().parents[2]
SCOPE = ("bench-tenant", "bench-subject")
# The app runs on Node, so the fair rival of a Rust program is a call inside Node, not a new Node process.
IN_NODE = """
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { parseMemoryBundle } from './src/lib/memory/memory-record-v2.ts';
const [file, reader, runs] = process.argv.slice(1);
const times = { inside: [], spawned: [] };
for (let run = 0; run < Number(runs) + 3; run += 1) {
  let start = performance.now();
  const count = parseMemoryBundle(readFileSync(file), 'bench-tenant', 'bench-subject').length;
  const inside = performance.now() - start;
  start = performance.now();
  const result = spawnSync(reader, ['--v2', file, 'bench-tenant', 'bench-subject'], { encoding: 'utf8' });
  const spawned = performance.now() - start;
  if (result.status !== 0 || !result.stdout.includes(String(count))) throw new Error('the readers disagree');
  if (run >= 3) { times.inside.push(inside); times.spawned.push(spawned); }
}
console.log(JSON.stringify(times));
"""


def corpus(records: int) -> bytes:
    """The same seed gives the same bytes everywhere."""
    rng = random.Random(1468)
    words = ["memory", "café", "ລາວ", "owner", "\U0001f9ea", 'quote"', "line\nbreak", "review", "source"]
    made = []
    for number in range(records):
        made.append(v2.upgrade_v1({
            "tenantId": SCOPE[0], "subjectId": SCOPE[1], "memoryKey": f"key-{number:06d}", "category": "fact",
            "content": " ".join(rng.choices(words, k=rng.randint(5, 120))), "sourceRef": f"docs/{number}.md",
            "status": "NOT VERIFIED", "version": 1, "createdAt": "2026-12-28T00:00:00.000Z",
            "updatedAt": "2026-12-28T00:00:00.000Z"}))
    return v2.dump_bundle(made)


def run_once(command: list[str]) -> tuple[float, float]:
    """Wall and processor milliseconds of one program run."""
    start = time.perf_counter()
    process = subprocess.Popen(command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    process.stdout.read()
    _, status, usage = os.wait4(process.pid, 0)
    wall = time.perf_counter() - start
    process.stdout.close()
    process.stderr.close()
    if status != 0:
        raise SystemExit(f"benchmark program failed: {command[0]}")
    return wall * 1000, (usage.ru_utime + usage.ru_stime) * 1000


def middle(values: list[float]) -> float:
    return round(statistics.median(values), 1)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--records", type=int, nargs="+", default=[10, 200, 1_000, 10_000])
    parser.add_argument("--runs", type=int, default=15)
    args = parser.parse_args()
    rust = ROOT / "native/target/release/glorifier-memory-reader"
    c = ROOT / "native/memory/glorifier-memory"
    report = {"machine": platform.machine(), "processors": os.cpu_count(), "python": platform.python_version(),
              "node": subprocess.check_output(["node", "--version"], text=True).strip(), "runs": args.runs, "sizes": []}
    node = ["node", "--no-warnings", "--experimental-transform-types", "--input-type=module", "-e"]
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder) / "bundle.jsonl"
        for size in args.records:
            data = corpus(size)
            file.write_bytes(data)
            programs = {
                "rust": [str(rust), "--v2", str(file), *SCOPE],
                "c": [str(c), str(Path(folder) / "none.sqlite"), "import-v2", *SCOPE, str(file), "--dry-run"],
                "python": [sys.executable, str(ROOT / "scripts/memory/memory_record_v2.py"), "verify", str(file),
                           "--tenant", SCOPE[0], "--subject", SCOPE[1]],
            }
            samples: dict[str, list[tuple[float, float]]] = {name: [] for name in programs}
            for number in range(args.runs + 1):
                for name, command in programs.items():  # interleaved, so a slow moment hits all of them
                    sample = run_once(command)
                    if number:  # the first run only fills the file cache
                        samples[name].append(sample)
            times = json.loads(subprocess.check_output([*node, IN_NODE, str(file), str(rust), str(args.runs)], cwd=ROOT))
            digests = []
            for _ in range(args.runs):
                start = time.perf_counter()
                for line in data.splitlines():
                    hashlib.sha256(line).digest()
                digests.append((time.perf_counter() - start) * 1000)
            report["sizes"].append({
                "records": size, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                "programs": {name: dict(zip(("wallMs", "cpuMs"), map(middle, zip(*rows)))) for name, rows in samples.items()},
                "insideNodeMs": middle(times["inside"]), "rustSpawnedFromNodeMs": middle(times["spawned"]),
                "digestsAloneMs": middle(digests),
            })
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
