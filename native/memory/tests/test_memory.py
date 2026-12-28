"""Black-box regression tests for the GLORIFIER C durable memory store."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

EXE = Path(__file__).resolve().parents[1] / 'glorifier-memory'


class MemoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / 'memory.sqlite'

    def run_memory(self, *args, db=None, check=True):
        return subprocess.run([str(EXE), str(db or self.db), *args],
                              text=True, capture_output=True, check=check)

    def test_survives_process_restart_and_preserves_provenance(self):
        self.run_memory('put', 'glorifier', 'mission', 'Governed AI', 'README.md')
        record = json.loads(self.run_memory('get', 'glorifier', 'mission').stdout)
        self.assertEqual(record['value'], 'Governed AI')
        self.assertEqual(record['source'], 'README.md')
        self.assertEqual(record['scope'], 'glorifier')
        self.assertEqual(record['key'], 'mission')
        self.assertTrue(record['created_at'].endswith('Z'))
        self.assertTrue(record['updated_at'].endswith('Z'))
        self.assertEqual(self.run_memory('integrity').stdout.strip(), 'ok')
        self.assertEqual(sqlite3.connect(self.db).execute('select count(*) from memory_v1').fetchone()[0], 1)

    def test_scope_isolation_and_update(self):
        self.run_memory('put', 'alpha', 'goal', 'one', 'human')
        self.run_memory('put', 'beta', 'goal', 'two', 'human')
        self.run_memory('put', 'alpha', 'goal', 'revised', 'new-source')
        self.assertEqual(json.loads(self.run_memory('get', 'alpha', 'goal').stdout)['value'], 'revised')
        self.assertEqual(json.loads(self.run_memory('get', 'alpha', 'goal').stdout)['source'], 'new-source')
        self.assertEqual(json.loads(self.run_memory('get', 'beta', 'goal').stdout)['value'], 'two')
        listed = json.loads(self.run_memory('list', 'alpha').stdout)
        self.assertEqual([x['key'] for x in listed], ['goal'])

    def test_untrusted_strings_are_data_and_json_is_valid(self):
        key = "a' OR 1=1 --"
        value = 'quoted "value"\\ newline\n tab\t and unicode ☯'
        self.run_memory('put', 'glorifier', key, value, 'test-source')
        self.assertEqual(json.loads(self.run_memory('get', 'glorifier', key).stdout)['value'], value)
        self.assertEqual(len(json.loads(self.run_memory('list', 'glorifier').stdout)), 1)
        self.assertEqual(self.run_memory('get', 'glorifier', 'absent', check=False).returncode, 3)

    def test_delete_and_backup(self):
        self.run_memory('put', 's', 'a', 'contents', 'source')
        backup = Path(self.tmp.name) / 'backup.sqlite'
        self.run_memory('backup', str(backup))
        self.assertEqual(json.loads(self.run_memory('get', 's', 'a', db=backup).stdout)['value'], 'contents')
        self.assertEqual(self.run_memory('backup', str(backup), check=False).returncode, 1)
        self.run_memory('delete', 's', 'a')
        self.assertEqual(self.run_memory('get', 's', 'a', check=False).returncode, 3)
        self.assertEqual(json.loads(self.run_memory('list', 's').stdout), [])

    def test_compiled_cli_backup_restores_canonical_snapshot_and_legacy_value(self):
        exporter = EXE.parents[2] / "scripts/memory/export_native_memory.py"
        import sys
        self.run_memory("put", "archive", "mission", 'ສະບາຍດີ 😀', "README.md")
        self.run_memory("put", "other", "mission", "not in scope", "README.md")
        def export(db):
            return subprocess.check_output([sys.executable, str(exporter), str(db),
                "--scope", "archive", "--tenant", "test", "--subject", "archive", "--category", "fact"])
        before = export(self.db)
        backup = self.db.with_name("backup.sqlite")
        self.run_memory("backup", str(backup))
        self.run_memory("put", "archive", "mission", "modified after backup", "README.md")
        self.assertNotEqual(before, export(self.db))
        self.assertEqual(before, export(backup))
        self.assertEqual('ສະບາຍດີ 😀', json.loads(before)["content"])
        self.assertEqual("NOT VERIFIED", json.loads(before)["status"])
        legacy = "界" * 3000
        self.run_memory("put", "archive", "oversized", legacy, "README.md")
        legacy_backup = self.db.with_name("legacy-backup.sqlite")
        self.run_memory("backup", str(legacy_backup))
        self.assertEqual(legacy, json.loads(self.run_memory(
            "get", "archive", "oversized", db=legacy_backup).stdout)["value"])

    def test_seed_records_glorifier_identity_with_provenance(self):
        self.run_memory('seed')
        identity = json.loads(self.run_memory('get', 'glorifier', 'identity').stdout)
        self.assertEqual(identity['value'], 'The governed intelligence layer for AI-powered businesses.')
        self.assertEqual(identity['source'], 'README.md')
        self.assertEqual(len(json.loads(self.run_memory('list', 'glorifier').stdout)), 3)
        self.run_memory('put', 'glorifier', 'identity', 'Customized identity', 'owner')
        self.run_memory('seed')  # idempotent; does not overwrite the owner
        self.assertEqual(len(json.loads(self.run_memory('list', 'glorifier').stdout)), 3)
        self.assertEqual(json.loads(self.run_memory('get', 'glorifier', 'identity').stdout)['value'], 'Customized identity')

    @unittest.skipUnless(os.name == 'posix', 'Malformed POSIX argument bytes')
    def test_malformed_utf8_is_rejected_before_persistence(self):
        # CLI memory records must be valid UTF-8 across every language binding.
        argv = [os.fsencode(str(EXE)), os.fsencode(str(self.db)), b'put',
                b'glorifier', b'malformed', b'\xff', b'contract-test']
        result = subprocess.run(argv, capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(self.run_memory('list', 'glorifier').stdout), [])

    def test_existing_malformed_database_text_still_emits_valid_json(self):
        # Old/imported databases can contain TEXT with invalid UTF-8 bytes.
        self.run_memory('seed')
        with sqlite3.connect(self.db) as conn:
            conn.execute("""INSERT INTO memory_v1(
                scope,memory_key,value,source,created_at,updated_at)
                VALUES('glorifier','legacy',CAST(X'FF' AS TEXT),'legacy',
                       '2026-11-23T00:00:00Z','2026-11-23T00:00:00Z')""")
        result = json.loads(self.run_memory('get', 'glorifier', 'legacy').stdout)
        self.assertEqual(result['value'], '\ufffd')
        self.assertTrue(json.loads(self.run_memory('list', 'glorifier').stdout))

    def test_backup_never_overwrites_existing_destination(self):
        self.run_memory('put', 's', 'a', 'contents', 'source')
        destination = Path(self.tmp.name) / 'sentinel.sqlite'
        destination.write_bytes(b'not a database: sentinel')
        self.assertNotEqual(self.run_memory('backup', str(destination), check=False).returncode, 0)
        self.assertEqual(destination.read_bytes(), b'not a database: sentinel')
        self.assertEqual(list(Path(self.tmp.name).glob('*.tmp*')), [])

    def test_invalid_inputs_rejected(self):
        self.assertNotEqual(self.run_memory('put', '', 'key', 'value', 'source', check=False).returncode, 0)
        self.assertNotEqual(self.run_memory('put', 's', '', 'value', 'source', check=False).returncode, 0)
        self.assertNotEqual(self.run_memory('put', 's', 'key', '', 'source', check=False).returncode, 0)
        self.assertNotEqual(self.run_memory('put', 's', 'key', 'value', '', check=False).returncode, 0)
        self.assertNotEqual(self.run_memory('put', 's', 'key', 'x' * 65537, 'source', check=False).returncode, 0)
        self.assertNotEqual(self.run_memory('unknown', check=False).returncode, 0)

    @unittest.skipUnless(os.name == 'posix', 'POSIX file permissions only')
    def test_private_database_permissions(self):
        self.run_memory('put', 's', 'a', 'v', 'source')
        self.assertEqual(self.db.stat().st_mode & 0o077, 0)

    EXPORTER = Path(__file__).resolve().parents[3] / 'scripts/memory/export_native_memory.py'
    FIXTURES = Path(__file__).resolve().parents[3] / 'docs/architecture/glorifier-memory-v1-fixtures.json'
    WIRE = Path(__file__).resolve().parents[3] / 'docs/architecture/glorifier-memory-v1-wire-fixtures.json'

    def export_scope(self, db, scope='archive', tenant='test', subject='archive', category='fact'):
        return subprocess.check_output([
            sys.executable, str(self.EXPORTER), str(db),
            '--scope', scope, '--tenant', tenant, '--subject', subject, '--category', category,
        ])

    def base_record(self, **overrides):
        record = {
            'tenantId': 'test', 'subjectId': 'archive', 'memoryKey': 'mission',
            'category': 'fact', 'content': 'Governed memory', 'sourceRef': 'README.md',
            'status': 'NOT VERIFIED', 'version': 1,
            'createdAt': '2026-12-16T14:00:00.000Z', 'updatedAt': '2026-12-16T14:00:00.000Z',
        }
        record.update(overrides)
        return record

    def import_records(self, records=(), *, raw=None, db=None, scope='archive',
                       tenant='test', subject='archive', category='fact',
                       dry_run=False, check=True, name='import.jsonl'):
        path = Path(self.tmp.name) / name
        if raw is not None:
            path.write_bytes(raw if isinstance(raw, bytes) else raw.encode('utf-8'))
        else:
            path.write_text(''.join(json.dumps(record, ensure_ascii=False) + '\n'
                                    for record in records), encoding='utf-8')
        args = ['import', scope, tenant, subject, category, str(path)]
        if dry_run:
            args.append('--dry-run')
        return self.run_memory(*args, db=db, check=check)

    def test_import_round_trip_idempotent_and_backup_compatible(self):
        self.run_memory('put', 'archive', 'a', 'first', 'README.md')
        self.run_memory('put', 'archive', 'z', 'ສະບາຍດີ\n"😀"\\ tab\t', 'docs/source.md')
        self.run_memory('put', 'other', 'not-exported', 'private-other-scope', 'README.md')
        exported = self.export_scope(self.db)
        source = Path(self.tmp.name) / 'export.jsonl'
        source.write_bytes(exported)
        target = self.db.with_name('target.sqlite')
        args = ['import', 'archive', 'test', 'archive', 'fact', str(source)]
        result = json.loads(subprocess.run(
            [str(EXE), str(target), *args], text=True, capture_output=True, check=True).stdout)
        self.assertEqual(2, result['validated'])
        self.assertEqual(2, result['inserted'])
        self.assertFalse(result['dry_run'])
        self.assertEqual(exported, self.export_scope(target))
        self.assertEqual('ສະບາຍດີ\n"😀"\\ tab\t',
                         json.loads(self.run_memory('get', 'archive', 'z', db=target).stdout)['value'])
        source_record = json.loads(exported.splitlines()[0])
        imported_record = json.loads(self.run_memory('get', 'archive', 'a', db=target).stdout)
        self.assertEqual((source_record['createdAt'], source_record['updatedAt']),
                         (imported_record['created_at'], imported_record['updated_at']))
        again = json.loads(subprocess.run(
            [str(EXE), str(target), *args], text=True, capture_output=True, check=True).stdout)
        self.assertEqual(0, again['inserted'])
        self.assertEqual(2, again['already_present'])
        self.assertEqual(exported, self.export_scope(target))
        self.assertEqual(self.run_memory('integrity', db=target).stdout.strip(), 'ok')
        self.assertEqual(self.run_memory('get', 'other', 'not-exported', db=target, check=False).returncode, 3)
        backup = target.with_name('imported-backup.sqlite')
        self.run_memory('backup', str(backup), db=target)
        self.assertEqual(exported, self.export_scope(backup))
        self.run_memory('delete', 'archive', 'a', db=target)
        self.assertEqual(1, len(json.loads(self.run_memory('list', 'archive', db=target).stdout)))

    def test_import_dry_run_is_read_only_and_creates_nothing(self):
        record = self.base_record()
        missing = self.db.with_name('absent.sqlite')
        dry = json.loads(self.import_records([record], db=missing, dry_run=True).stdout)
        self.assertTrue(dry['dry_run'])
        self.assertEqual((1, 1, 0), (dry['validated'], dry['would_insert'], dry['already_present']))
        self.assertFalse(missing.exists())
        self.run_memory('put', 'archive', 'a', 'existing', 'README.md')
        before = self.db.read_bytes()
        dry = json.loads(self.import_records([record], dry_run=True).stdout)
        self.assertEqual(1, dry['would_insert'])
        self.assertEqual(before, self.db.read_bytes())
        self.assertEqual(self.run_memory('get', 'archive', 'mission', check=False).returncode, 3)

    def test_import_rejects_conflict_and_rolls_back_whole_batch(self):
        self.run_memory('put', 'archive', 'zzz', 'original', 'README.md')
        existing = json.loads(self.run_memory('get', 'archive', 'zzz').stdout)
        conflict = self.base_record(memoryKey='zzz', content='changed', sourceRef=existing['source'],
                                    createdAt=existing['created_at'], updatedAt=existing['updated_at'])
        new = self.base_record(memoryKey='aaa', content='must not appear')
        failed = self.import_records([new, conflict], check=False)
        self.assertEqual(2, failed.returncode)
        self.assertEqual('original', json.loads(self.run_memory('get', 'archive', 'zzz').stdout)['value'])
        self.assertEqual(self.run_memory('get', 'archive', 'aaa', check=False).returncode, 3)
        self.assertEqual(1, len(json.loads(self.run_memory('list', 'archive').stdout)))
        # Only one differing field (source or timestamp) is still a conflict.
        for field, value in [('sourceRef', 'other-source'), ('createdAt', '2026-12-17T14:00:00.000Z'),
                             ('updatedAt', '2026-12-17T14:00:00.000Z')]:
            with self.subTest(field=field):
                variant = self.base_record(memoryKey='zzz', content='original', sourceRef='README.md',
                                           createdAt=existing['created_at'], updatedAt=existing['updated_at'])
                variant[field] = value
                self.assertEqual(2, self.import_records([variant], check=False).returncode)
        self.assertEqual('original', json.loads(self.run_memory('get', 'archive', 'zzz').stdout)['value'])
        # Dry-run also reports the conflict without writing.
        self.assertEqual(2, self.import_records([conflict], dry_run=True, check=False).returncode)

    def test_import_rejects_duplicate_keys_and_corrupt_records(self):
        cases = []
        for name, record in [
            ('missing provenance', self.base_record(sourceRef='')),
            ('whitespace content', self.base_record(content=' \t')),
            ('verified status', self.base_record(status='VERIFIED')),
            ('version two', self.base_record(version=2)),
            ('fractional version', self.base_record(version=1.5)),
            ('year zero', self.base_record(createdAt='0000-01-01T00:00:00.000Z')),
            ('invalid calendar date', self.base_record(updatedAt='2026-02-30T10:00:00.000Z')),
            ('traversal identifier', self.base_record(memoryKey='../escape')),
            ('unknown category', self.base_record(category='other')),
            ('extra field', {**self.base_record(), 'executeAction': 'yes'}),
            ('missing field', {k: v for k, v in self.base_record().items() if k != 'sourceRef'}),
            ('oversized content', self.base_record(content='x' * 8193)),
            ('oversized source', self.base_record(sourceRef='s' * 1025)),
        ]:
            cases.append((name, json.dumps(record, ensure_ascii=False) + '\n'))
        cases.append(('malformed json', '{"tenantId":"test"\n'))
        cases.append(('duplicate keys in line', json.dumps(self.base_record())[:-1] +
                      ',"memoryKey":"other"}\n'))
        cases.append(('duplicate records', '\n'.join(json.dumps(self.base_record()) for _ in range(2)) + '\n'))
        cases.append(('nul escape', json.dumps(self.base_record(content='a\u0000b')) + '\n'))
        cases.append(('lone surrogate', json.dumps(self.base_record(content='\ud800'), ensure_ascii=True) + '\n'))
        cases.append(('oversized line', '{"content":"' + 'x' * 17000 + '"}\n'))
        raw_record = json.dumps(self.base_record(content='placeholder'), ensure_ascii=False)
        cases.append(('invalid utf8 bytes', raw_record.replace('placeholder', 'bad\udcff').encode(
            'utf-8', 'surrogateescape') + b'\n'))
        for index, (name, raw) in enumerate(cases):
            with self.subTest(name=name):
                target = self.db.with_name(f'corrupt-{index}.sqlite')
                result = self.import_records(raw=raw, db=target, check=False)
                self.assertEqual(2, result.returncode, name)
                self.assertFalse(target.exists(), name)
        empty = self.import_records(raw=b'\n  \r\n', dry_run=True)
        self.assertEqual(0, json.loads(empty.stdout)['validated'])
        self.assertEqual(b'', empty.stderr.encode())
        # Mapping mismatches fail even with an otherwise valid record.
        record = self.base_record()
        for label, options in [
            ('tenant', {'tenant': 'other'}), ('subject', {'subject': 'other'}),
            ('category', {'category': 'decision'}), ('scope', {'scope': 's' * 129}),
        ]:
            with self.subTest(mapping=label):
                target = self.db.with_name(f'mapping-{label}.sqlite')
                result = self.import_records([record], db=target, check=False, **options)
                self.assertEqual(2, result.returncode, label)
                self.assertFalse(target.exists(), label)
        # Record count is bounded to 1000 per import.
        records = [self.base_record(memoryKey=f'k{i:04d}') for i in range(1001)]
        target = self.db.with_name('over-limit.sqlite')
        self.assertEqual(2, self.import_records(records, db=target, dry_run=True, check=False).returncode)
        self.assertFalse(target.exists())
        accepted = json.loads(self.import_records(records[:1000], dry_run=True).stdout)
        self.assertEqual(1000, accepted['would_insert'])

    def test_import_cross_language_fixture_parity(self):
        contract = json.loads(self.FIXTURES.read_text(encoding='utf-8'))['cases']
        for index, entry in enumerate(contract):
            record = entry['record']
            tenant = record['tenantId'] if isinstance(record.get('tenantId'), str) else 'test'
            subject = record['subjectId'] if isinstance(record.get('subjectId'), str) else 'archive'
            category = record['category'] if isinstance(record.get('category'), str) else 'fact'
            raw = json.dumps(record, ensure_ascii=False) + '\n'
            with self.subTest(name=entry['name']):
                target = self.db.with_name(f'fixture-{index}.sqlite')
                result = self.import_records(raw=raw, db=target, scope='fixtures', tenant=tenant,
                                             subject=subject, category=category,
                                             dry_run=True, check=False)
                if entry['valid']:
                    self.assertEqual(0, result.returncode, entry['name'] + ': ' + result.stderr)
                    self.assertEqual(1, json.loads(result.stdout)['would_insert'])
                else:
                    self.assertEqual(2, result.returncode, entry['name'])
                self.assertFalse(target.exists())

    def wire_verdict(self, raw, name='wire.jsonl'):
        result = self.import_records(raw=raw, db=self.db.with_name('wire.sqlite'), scope='wire',
                                     tenant='glorifier', subject='agent-1', name=name,
                                     dry_run=True, check=False)
        self.assertIn(result.returncode, (0, 2), result.stderr)
        return result.returncode == 0

    def test_shared_raw_lines_get_the_same_verdict_as_the_other_languages(self):
        for entry in json.loads(self.WIRE.read_text(encoding='utf-8'))['lines']:
            raw = bytes.fromhex(entry['hex']) if 'hex' in entry else entry['line'].encode('utf-8')
            with self.subTest(name=entry['name']):
                self.assertEqual(entry['valid'], self.wire_verdict(raw + b'\n'))

    def test_import_refuses_text_any_reader_would_trim_to_nothing(self):
        wire = json.loads(self.WIRE.read_text(encoding='utf-8'))
        record = json.loads(wire['template'])
        cases = [(blank, False) for blank in wire['blankText']]
        cases += [(blank + 'x' + blank, True) for blank in wire['blankText']]
        cases += [(visible, True) for visible in wire['visibleText']]
        for field in ('content', 'sourceRef'):
            for text, valid in cases:
                for escaped in (True, False):
                    with self.subTest(field=field, text=ascii(text), escaped=escaped):
                        raw = json.dumps({**record, field: text}, ensure_ascii=escaped).encode('utf-8')
                        self.assertEqual(valid, self.wire_verdict(raw))

    def test_import_line_limit_counts_the_line_feed(self):
        record = json.dumps(self.base_record(tenantId='glorifier', subjectId='agent-1')).encode()
        padded = record.ljust(16384)
        self.assertTrue(self.wire_verdict(padded))
        self.assertTrue(self.wire_verdict(padded[:-1] + b'\n'))
        self.assertFalse(self.wire_verdict(padded + b'\n'))

    def test_import_total_input_is_bounded(self):
        self.assertTrue(self.wire_verdict(b'\n' * (16 * 1024 * 1024)))
        self.assertFalse(self.wire_verdict(b'\n' * (16 * 1024 * 1024 + 1)))


if __name__ == '__main__':
    unittest.main()
