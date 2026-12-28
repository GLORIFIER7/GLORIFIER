"""Black-box tests for memory-v2 import, export and erase in the C store."""
from contextlib import closing
import json
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

EXE = Path(__file__).resolve().parents[1] / 'glorifier-memory'
ROOT = EXE.parents[2]
sys.path.insert(0, str(ROOT / 'scripts/memory'))
import memory_record_v2 as v2

FIXTURES = json.loads((ROOT / 'docs/architecture/glorifier-memory-v2-fixtures.json').read_text(encoding='utf-8'))
SCOPE = (FIXTURES['scope']['tenantId'], FIXTURES['scope']['subjectId'])


def record(key='note', *, tenant=SCOPE[0], subject=SCOPE[1], **changes):
    base = v2.upgrade_v1({**FIXTURES['upgrades'][0]['v1'], 'tenantId': tenant, 'subjectId': subject, 'memoryKey': key})
    return {**base, **changes}


def revise(previous, **changes):
    return {**previous, 'version': previous['version'] + 1, 'supersedesSha256': v2.revision_sha256(previous), **changes}


class MemoryV2Tests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.db = self.folder / 'memory.sqlite'

    def run_memory(self, *args, db=None):
        return subprocess.run([str(EXE), str(db or self.db), *map(str, args)], capture_output=True, check=False)

    def load(self, data, *, db=None, scope=SCOPE, dry_run=False):
        path = self.folder / 'bundle.jsonl'
        path.write_bytes(data if isinstance(data, bytes) else v2.dump_bundle(data))
        return self.run_memory('import-v2', *scope, path, *(['--dry-run'] if dry_run else []), db=db)

    def counts(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        return summary['added'], summary['already_present']

    def dump(self, db=None, scope=SCOPE):
        result = self.run_memory('export-v2', *scope, db=db)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def test_shared_lines_and_bundles(self):
        for entry in FIXTURES['lines']:
            raw = bytes.fromhex(entry['hex']) if 'hex' in entry else entry['line'].encode('utf-8')
            with self.subTest(name=entry['name']):
                target = self.folder / 'line.sqlite'
                # A canonical linked line is valid wire data, but importing it alone
                # cannot establish its predecessor on a new store.
                if entry['valid'] and json.loads(raw)['supersedesSha256'] is not None:
                    result = self.load(raw + b'\n', db=target, dry_run=True)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn(b'predecessor', result.stderr)
                    self.assertFalse(target.exists())
                    continue
                result = self.load(raw + b'\n', db=target)
                self.assertEqual(result.returncode, 0 if entry['valid'] else 2, result.stderr)
                if entry['valid']:
                    self.assertEqual(self.dump(target), raw + b'\n')
                    target.unlink()
                self.assertFalse(target.exists(), 'a refused file must not create a database')
        for entry in FIXTURES['bundles']:
            data = ''.join(line + '\n' for line in entry['lines']).encode('utf-8')
            with self.subTest(name=entry['name']):
                result = self.load(data, dry_run=True)
                # C computes no digest, so it cannot see the one fault that needs it.
                expected = entry['valid'] or entry.get('needsDigest', False)
                # A wire-valid suffix cannot be persisted in an empty store.
                if expected and entry['lines'] and json.loads(entry['lines'][0])['supersedesSha256'] is not None:
                    expected = False
                    self.assertIn(b'predecessor', result.stderr)
                self.assertEqual(result.returncode, 0 if expected else 2, result.stderr)
                self.assertFalse(self.db.exists())

    def test_a_repeated_import_changes_nothing_and_a_next_revision_extends_history(self):
        first, other = record(), record('zebra', classification='public')
        second = revise(first, content='second')
        self.assertEqual(self.counts(self.load([first, other])), (2, 0))
        self.assertEqual(self.counts(self.load([first, other])), (0, 2))
        self.assertEqual(self.counts(self.load([first, second], dry_run=True)), (1, 1))
        self.assertEqual(self.dump(), v2.dump_bundle([first, other]))
        self.assertEqual(self.counts(self.load([first, second])), (1, 1))
        self.assertEqual(self.counts(self.load([second, revise(second, content='third')])), (1, 1))
        self.assertEqual(self.dump(), v2.dump_bundle([first, second, revise(second, content='third'), other]))

    def test_linked_suffix_needs_predecessor_unlike_a_migrated_anchor(self):
        first = record()
        second = revise(first, content='second')
        unrelated = record('unrelated')
        self.counts(self.load([unrelated]))
        before = self.dump()
        for dry_run in (True, False):
            result = self.load([second], dry_run=dry_run)
            self.assertEqual((result.returncode, result.stdout), (2, b''))
            self.assertIn(b'predecessor', result.stderr)
            self.assertEqual(self.dump(), before)
        migrated = {**second, 'supersedesSha256': None}
        self.assertEqual(self.counts(self.load([migrated])), (1, 0))
        self.assertEqual(self.dump(), v2.dump_bundle([migrated, unrelated]))

    def test_conflicts_leave_everything_as_it_was(self):
        first, second = record(), revise(record(), content='second')
        self.load([first, second])
        before = self.dump()
        fork = revise(first, content='fork')
        for name, records in {
            'same version with other text': [first, fork],
            'fork further on': [first, fork, revise(fork, content='later')],
            'next revision without the one it builds on': [revise(second, content='third')],
            'record ID that belongs to another key': [record('new', recordId=first['recordId'])],
            'one good record before a conflict': [record('aaa'), first, fork],
        }.items():
            for dry_run in (True, False):
                with self.subTest(name=name, dry_run=dry_run):
                    result = self.load(records, dry_run=dry_run)
                    self.assertEqual((result.returncode, result.stdout), (2, b''))
                    self.assertIn(b'conflict', result.stderr)
                    self.assertNotIn(b'fork', result.stderr)
                    self.assertEqual(self.dump(), before)

    def test_two_owners_never_see_each_other(self):
        mine, theirs = record(content='mine'), record(tenant='someone-else', content='theirs')
        same_tenant = record(subject='agent-2', content='neighbour')
        for item in (mine, theirs, same_tenant):
            self.assertEqual(self.counts(self.load([item], scope=(item['tenantId'], item['subjectId']))), (1, 0))
        for item in (mine, theirs, same_tenant):
            self.assertEqual(self.dump(scope=(item['tenantId'], item['subjectId'])), v2.dump_bundle([item]))
        self.assertEqual(self.load([mine], scope=('someone-else', SCOPE[1])).returncode, 2)
        self.assertEqual(self.dump(scope=('nobody', SCOPE[1])), b'')
        self.assertEqual(json.loads(self.run_memory('erase-v2', *SCOPE, 'note').stdout), {'erased_revisions': 1})
        self.assertEqual(self.dump(), b'')
        self.assertEqual(self.dump(scope=('someone-else', SCOPE[1])), v2.dump_bundle([theirs]))

    def test_backup_restores_history_and_version_1_rows_stay_as_they_were(self):
        self.run_memory('put', 'legacy', 'note', 'version 1 text', 'README.md')
        legacy = self.run_memory('get', 'legacy', 'note').stdout
        first = record()
        self.load([first, revise(first, content='ສະບາຍດີ 😀\n"\\')])
        saved, backup = self.dump(), self.folder / 'backup.sqlite'
        self.assertEqual(self.run_memory('backup', backup).returncode, 0)
        self.run_memory('erase-v2', *SCOPE, 'note')
        self.assertEqual(self.dump(backup), saved)
        self.assertEqual(self.counts(self.load(saved)), (2, 0))
        self.assertEqual(self.dump(), saved)
        for db in (self.db, backup):
            self.assertEqual(self.run_memory('get', 'legacy', 'note', db=db).stdout, legacy)
            with closing(sqlite3.connect(db)) as connection:
                self.assertEqual(connection.execute('PRAGMA user_version').fetchone(), (1,))

    def test_a_damaged_row_stops_the_whole_export(self):
        first = record()
        self.load([first, record('zebra')])
        for column, value in (('line', v2.canonical({**first, 'content': 'edited'}).decode() + ' '),
                              ('line', v2.canonical(record('other')).decode()), ('record_id', 'mem_' + '0' * 32)):
            with self.subTest(column=column):
                copy = self.folder / 'damaged.sqlite'
                self.run_memory('backup', copy)
                with closing(sqlite3.connect(copy)) as connection, connection:
                    connection.execute(f"UPDATE memory_v2 SET {column}=? WHERE memory_key='zebra'", (value,))
                result = self.run_memory('export-v2', *SCOPE, db=copy)
                self.assertEqual((result.returncode, result.stdout), (1, b''))
                copy.unlink()
        absent = self.folder / 'absent.sqlite'
        self.assertEqual(self.run_memory('export-v2', *SCOPE, db=absent).returncode, 3)
        self.assertFalse(absent.exists())

    def test_a_killed_import_leaves_all_or_nothing(self):
        kept = record('aaa')
        self.load([kept])
        bundle = self.folder / 'large.jsonl'
        many = [record(f'k{i:05}', recordId=f'mem_{i:032x}', content='x' * 500) for i in range(6000)]
        bundle.write_bytes(v2.dump_bundle(many))
        outcomes = set()
        for delay in (0.01, 0.03, 0.06, 0.1, 0.15):
            process = subprocess.Popen([str(EXE), str(self.db), 'import-v2', *SCOPE, str(bundle)],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            time.sleep(delay)
            process.send_signal(signal.SIGKILL)
            process.wait()
            lines = self.dump().count(b'\n')
            self.assertIn(lines, (1, 6001))
            outcomes.add(lines)
            self.assertEqual(self.run_memory('integrity').stdout, b'ok\n')
        self.assertIn(1, outcomes, 'no run was stopped before it finished')
        self.load(bundle.read_bytes())
        self.assertEqual(self.dump(), v2.dump_bundle([kept, *many]))

    def test_usage_errors_do_not_touch_a_database(self):
        for arguments in (['import-v2', *SCOPE], ['import-v2', *SCOPE, 'x', '--force'], ['export-v2', SCOPE[0]],
                          ['export-v2', '../x', SCOPE[1]], ['import-v2', '', SCOPE[1], 'x']):
            self.assertEqual(self.run_memory(*arguments).returncode, 2, arguments)
        self.assertEqual(self.run_memory('import-v2', *SCOPE, self.folder / 'absent').returncode, 1)
        self.assertFalse(self.db.exists())
        self.assertEqual(self.counts(self.load(b'')), (0, 0))
        self.assertFalse(self.db.exists())

    def test_a_file_that_changes_while_the_import_waits_is_refused(self):
        mine, theirs = record('mine'), record('theirs', tenant='someone-else')
        self.counts(self.load([mine]))
        path = self.folder / 'waiting.jsonl'
        initial = record('added', content='first')
        for changed in (v2.dump_bundle([theirs]), b'', v2.dump_bundle([initial, record('later', recordId='mem_' + 'e' * 32)]),
                        v2.dump_bundle([{**initial, 'content': 'other'}])):  # same scope, count and byte length
            path.write_bytes(v2.dump_bundle([initial]))
            with closing(sqlite3.connect(self.db, isolation_level=None)) as blocker:
                blocker.execute('BEGIN IMMEDIATE')
                waiting = subprocess.Popen([str(EXE), str(self.db), 'import-v2', *SCOPE, str(path)],
                                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                time.sleep(0.5)  # The first read is over and the program waits for the database.
                self.assertIsNone(waiting.poll())
                path.write_bytes(changed)
                blocker.execute('ROLLBACK')
            output, error = waiting.communicate(timeout=20)
            self.assertEqual((waiting.returncode, output), (2, b''), error)
            self.assertIn(b'changed while it was read', error)
            self.assertEqual(self.dump(), v2.dump_bundle([mine]))


if __name__ == '__main__':
    unittest.main()
