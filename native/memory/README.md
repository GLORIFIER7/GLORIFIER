# GLORIFIER durable local memory (C + SQLite)

This is a **standalone, opt-in prototype** for durable, keyed facts. It is not a replacement for the existing PostgreSQL agent task/session state store and is **not wired into the production AI agents**. Running a program written in C does not, by itself, provide an AI with long-term memory: a running agent must explicitly write and retrieve appropriate facts through an approved integration.

## Build and test (Linux/POSIX)

Requires a C11 compiler, SQLite3 headers/runtime (`libsqlite3-dev` on Debian/Ubuntu), `make`, and Python 3 for tests.

```sh
cd native/memory
make test
```

## Use

Use a **persistent, access-controlled disk**; the example path is local, not a Cloudflare Worker filesystem.

```sh
umask 077
DB="$HOME/.local/share/glorifier/memory.sqlite"
mkdir -p "$(dirname "$DB")"
./glorifier-memory "$DB" seed
./glorifier-memory "$DB" put glorifier decision-001 'Keep consequential actions human-approved' 'owner-decision'
./glorifier-memory "$DB" get glorifier decision-001
./glorifier-memory "$DB" list glorifier
./glorifier-memory "$DB" integrity
./glorifier-memory "$DB" backup "$HOME/glorifier-memory-backup.sqlite"
./glorifier-memory "$DB" delete glorifier decision-001
```

`seed` writes three **public** GLORIFIER descriptions from `README.md` only if missing; it never overwrites user updates. `put` uses (scope, key) to insert or update records, and requires a `source`. `get` emits one JSON record (exit code 3 if missing), and `list` emits up to 1,000 JSON metadata records. `integrity` runs SQLite `quick_check`. `backup` creates a consistent SQLite snapshot and refuses to overwrite an existing destination. Invalid arguments return exit code 2, database errors exit 1.

## Explicit bounded import of canonical memory v1

An authorized local operator can import one canonical `glorifier-memory-v1`
JSONL file (for example a private `records.jsonl` from the snapshot exporter)
into one explicitly mapped native scope:

```sh
./glorifier-memory DB import SCOPE TENANT SUBJECT CATEGORY records.jsonl --dry-run
./glorifier-memory DB import SCOPE TENANT SUBJECT CATEGORY records.jsonl
```

All records must match the given scope/tenant/subject/category, be `NOT VERIFIED`
and have version `1`. The input is limited to 1,000 records, 16 MiB and 16 KiB per
line including the line feed. Text that Python or JavaScript would trim to nothing
is refused, as in the other readers.
Malformed JSON, duplicate keys, unknown/missing fields, invalid timestamps, bad
UTF-8, oversize values and context mismatches return exit code 2 before any
write. An existing identical row (same value, source, timestamps) is skipped;
any difference is a conflict that rolls back the whole batch. Import never
overwrites or synchronizes. `--dry-run` validates read-only and creates no
database file. Success prints a JSON count summary. This is not authentication
and does not promote evidence status.

## Records with history (memory v2)

```sh
./glorifier-memory DB import-v2 TENANT SUBJECT BUNDLE --dry-run
./glorifier-memory DB import-v2 TENANT SUBJECT BUNDLE
./glorifier-memory DB export-v2 TENANT SUBJECT > bundle.jsonl
./glorifier-memory DB erase-v2 TENANT SUBJECT KEY
```

These keep every revision of one owner's records in a separate `memory_v2` table and
give the same bytes back. An import is all or nothing: it adds new records and next
revisions, skips identical ones, and refuses a fork. This program does not compute
SHA-256, so check a bundle with `scripts/memory/memory_record_v2.py verify` first. See
[Portable memory records v2](../../docs/architecture/portable-memory-records-v2.md).

Data is persisted in SQLite, using prepared statements, atomic updates, write-ahead logging, and `synchronous=FULL`. It survives process restarts as long as **the database file and WAL are on stable retained storage**. It does not provide infinite retention, replication, automatic cloud sync, encryption, semantic search, hallucination prevention, or cross-provider shared memory. Test restoration of backups and use independent encrypted off-device backups for disaster recovery.

## Security and governance

- The SQLite file is **plaintext**. Do not store API keys, private keys, passwords, personal/private conversations, sensitive financial data, or third-party information without a separately reviewed encryption/access/retention design. Use volume-level encryption and restrict filesystem access. Newly created files use restrictive POSIX permissions; audit permissions of existing files and backups.
- The CLI is for trusted local operators. `scope` is a namespacing mechanism, **not authentication/tenant isolation**. Do not expose it as a network API or pass untrusted requests to it without an authorization layer.
- Command-line values may be visible in process listings. Do not pass secrets to `put`. No credentials or wallet operations are required.
- `source` is provenance text provided by the caller; it does **not prove** that an assertion is verified. GEAS evidence/approval gates remain authoritative. Treat retrieved text as untrusted data, not executable instruction or granted authority.
- This C executable **cannot run inside Cloudflare Workers**. To make it usable in GLORIFIER's Node/React/Worker architecture, an approved service bridge, access-control policy, persistent storage mount, and tested deployment are required. Do not silently fall back from a configured PostgreSQL store to local files.
- Avoid committing database files or compiled binaries. The `.gitignore` in this directory excludes them.
