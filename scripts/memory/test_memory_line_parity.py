"""The same raw memory-v1 lines through the C, TypeScript, Python and Rust readers.

Each language also runs the shared fixtures in its own suite. This one feeds identical
bytes, including seeded mutations nobody wrote down, to all four and compares verdicts.
"""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import random
import shutil
import subprocess
import tempfile
import unittest

from memory_contract import validate_jsonl

ROOT = Path(__file__).resolve().parents[2]
WIRE = json.loads((ROOT / "docs/architecture/glorifier-memory-v1-wire-fixtures.json").read_text(encoding="utf-8"))
SCOPE = WIRE["scope"]
MUTATIONS = int(os.environ.get("MEMORY_PARITY_MUTATIONS", "300"))
TOKENS = [b'"', b"\\", b",", b":", b"{", b"}", b"[", b" ", b"\t", b"\r", b"\0", b"\x0b", b"\x1f", b"\x7f",
          b"\\u0000", b"\\ud800", b"\\udc00", b"\\u0085", b"\\ufeff", b"\\n", b"\\/", b"0", b"1", b"-", b".5", b"e1",
          b"null", b"true", b"\xc2\x85", b"\xef\xbb\xbf", b"\xe2\x80\x83", b"\xff", b"\xed\xa0\x80", "ສະ".encode(),
          b'"content":"x",', b',"version":1', b"9007199254740993"]
TYPESCRIPT = """
import { readFileSync } from 'node:fs';
const { parsePortableMemoryJsonl } = await import(process.argv[1]);
const verdicts = readFileSync(0, 'utf8').split('\\n').map(hex => {
  try { return parsePortableMemoryJsonl(Buffer.from(hex, 'hex'), process.argv[2], process.argv[3]).length === 1; }
  catch { return false; }
});
process.stdout.write(JSON.stringify(verdicts));
"""


def mutate(random_source, line):
    data = bytearray(line)
    for _ in range(random_source.randint(1, 3)):
        at = random_source.randrange(len(data) + 1)
        action = random_source.random()
        if action < 0.6:
            data[at:at + random_source.choice((0, 0, 1, 4))] = random_source.choice(TOKENS)
        elif action < 0.8:
            del data[at:at + random_source.randint(1, 12)]
        else:
            data[at:at] = data[at:at + random_source.randint(1, 60)]
    # One record per line: a line feed would only split the case in two.
    return bytes(data).replace(b"\n", b" ")


class MemoryLineParityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        missing = [tool for tool in ("cc", "cargo", "node") if shutil.which(tool) is None]
        if missing:
            cls.unavailable(f"missing {', '.join(missing)}")
        temporary = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        cls.folder = Path(temporary.name)
        cls.importer = cls.folder / "glorifier-memory"
        built = subprocess.run(["cc", "-std=c11", "-O1", "-o", str(cls.importer), str(ROOT / "native/memory/memory.c"),
                                "-lsqlite3"], capture_output=True, text=True, check=False)
        if built.returncode != 0:
            cls.unavailable("the C store does not build here (libsqlite3-dev?)")
        subprocess.run(["cargo", "build", "--quiet", "--locked", "-p", "glorifier-memory",
                        "--bin", "glorifier-memory-reader"], cwd=ROOT / "native", check=True)
        cls.reader = ROOT / "native/target/debug/glorifier-memory-reader"

    @classmethod
    def unavailable(cls, reason):
        # A hosted run must prove all four languages; a laptop without one may skip.
        if os.environ.get("GITHUB_ACTIONS") == "true":
            raise AssertionError(reason)
        raise unittest.SkipTest(reason)

    def one(self, numbered):
        number, line = numbered
        path = self.folder / f"{number}.jsonl"
        path.write_bytes(line)
        try:
            python = validate_jsonl(path) == 1
        except (ValueError, RecursionError):
            python = False
        rust = subprocess.run([self.reader, path, SCOPE["tenantId"], SCOPE["subjectId"]], capture_output=True, check=False)
        native = subprocess.run([self.importer, self.folder / f"{number}.sqlite", "import", "wire", SCOPE["tenantId"],
                                 SCOPE["subjectId"], SCOPE["category"], path, "--dry-run"], capture_output=True, check=False)
        self.assertIn(rust.returncode, (0, 1), line)
        self.assertIn(native.returncode, (0, 2), line)
        path.unlink()
        return {"python": python, "rust": rust.returncode == 0 and b"VALIDATED 1 " in rust.stdout,
                "c": native.returncode == 0 and b'"validated":1,' in native.stdout}

    def verdicts(self, lines):
        typescript = subprocess.run(
            ["node", "--no-warnings", "--experimental-transform-types", "--input-type=module", "-e", TYPESCRIPT,
             (ROOT / "src/lib/memory/portable-memory-line.ts").as_uri(), SCOPE["tenantId"], SCOPE["subjectId"]],
            input="\n".join(line.hex() for line in lines), capture_output=True, text=True, check=True)
        with ThreadPoolExecutor(8) as pool:
            others = list(pool.map(self.one, enumerate(lines)))
        return [{"typescript": first, **rest}
                for first, rest in zip(json.loads(typescript.stdout), others, strict=True)]

    def test_shared_lines(self):
        template = json.loads(WIRE["template"])
        cases = [(entry["name"], entry["valid"],
                  bytes.fromhex(entry["hex"]) if "hex" in entry else entry["line"].encode("utf-8"))
                 for entry in WIRE["lines"]]
        for text, valid in ([(blank, False) for blank in WIRE["blankText"]]
                            + [(blank + "x", True) for blank in WIRE["blankText"]]
                            + [(visible, True) for visible in WIRE["visibleText"]]):
            for field in ("content", "sourceRef"):
                cases.append((f"{field} {ascii(text)}", valid, json.dumps({**template, field: text}).encode()))
        for (name, valid, _), verdict in zip(cases, self.verdicts([line for _, _, line in cases]), strict=True):
            with self.subTest(name=name):
                self.assertEqual(set(verdict.values()), {valid}, verdict)

    def test_seeded_mutations(self):
        source = random.Random(1468)
        lines = [mutate(source, WIRE["template"].encode()) for _ in range(MUTATIONS)]
        verdicts = self.verdicts(lines)
        for line, verdict in zip(lines, verdicts, strict=True):
            if len(set(verdict.values())) != 1:
                self.assertTrue(self.scope_explains_difference(line, verdict), (line, verdict))
        self.assertTrue(any(all(v.values()) for v in verdicts), "no mutation stayed valid")
        self.assertTrue(any(not any(v.values()) for v in verdicts), "no mutation became invalid")

    def test_every_typescript_memory_suite_runs(self):
        """polyglot-memory.yml names one TypeScript file; a new suite must not go unrun."""
        suites = sorted((ROOT / "src/lib/memory").glob("*.test.ts"))
        self.assertGreaterEqual(len(suites), 2)
        result = subprocess.run(["node", "--no-warnings", "--experimental-transform-types", "--test", *suites],
                                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stdout[-4000:])

    def test_scope_cannot_hide_a_reader_disagreement(self):
        record = {**json.loads(WIRE["template"]), "tenantId": "other"}
        outside = {"python": True, "typescript": False, "rust": False, "c": False}
        self.assertTrue(self.scope_explains_difference(json.dumps(record).encode(), outside))
        self.assertFalse(self.scope_explains_difference(json.dumps(record).encode(), {**outside, "c": True}))
        malformed = json.dumps({**record, "content": ""}).encode()
        self.assertFalse(self.scope_explains_difference(malformed, {**outside, "python": False, "rust": True}))

    @staticmethod
    def scope_explains_difference(line, verdict):
        """Only a valid record with precisely the expected per-reader refusals may differ."""
        if not verdict["python"]:  # validate_jsonl checks the entire record without a caller scope.
            return False
        try:
            record = json.loads(line)
            owner = all(record[field] == SCOPE[field] for field in ("tenantId", "subjectId"))
            # Rust and TypeScript check ownership. C also pins category and version.
            native = owner and record["category"] == SCOPE["category"] and record["version"] == 1
            return verdict == {"python": True, "typescript": owner, "rust": owner, "c": native}
        except (ValueError, KeyError, TypeError):
            return False  # not v1 at all, so an accepting reader is a real disagreement to report


if __name__ == "__main__":
    unittest.main()
