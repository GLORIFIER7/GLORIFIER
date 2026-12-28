# Portable memory records v2 (opt-in)

**Status:** implemented and tested on synthetic data. NOT VERIFIED in production: no
database was changed, nothing runs it automatically, and no agent reads it yet.
Version 1 files, tables and commands keep working unchanged.

Version 1 says what is remembered now. Version 2 also says which record it is, what
it replaced, where the text came from and who may see it, so that a store can be
copied, compared and restored without guessing.

## One record revision is one exact line

A line is the ten version 1 fields plus seven more, as JSON with sorted fields, no
spaces, the shortest escapes and raw UTF-8. Any other spelling is refused, so the same
revision is the same bytes and the same SHA-256 in every language.

| Field | Meaning |
| --- | --- |
| `format` | always `glorifier-memory-v2` |
| `recordId` | `mem_` and 32 hex digits; stays the same for the record's whole life |
| `supersedesSha256` | SHA-256 of the line this one replaces, without its line feed; null in version 1 |
| `sourceRevision`, `sourceSha256` | which version of the source was read, and its digest; null if unknown |
| `classification` | `unclassified`, `public`, `internal`, `confidential` or `restricted` |
| `expiresAt` | when the text stops being current, or null |

`status` is still always `NOT VERIFIED`. A digest shows that bytes did not change. It
does not show that a statement is true, who wrote it, or that a reader may see it.

A **bundle** holds every revision of one tenant and subject, ordered by key and then
version, up to 10,000 lines and 64 MiB. A gap, a fork, a record of another owner or a
truncated last line refuses the whole bundle.

`glorifier-memory-v2.schema.json` describes the fields and
`glorifier-memory-v2-fixtures.json` holds the shared test lines and bundles.

## Who does what

| Part | Reads and checks | Writes | Does not check |
| --- | --- | --- | --- |
| Python `scripts/memory/memory_record_v2.py` | lines, bundles, digests | upgraded v1 exports | |
| TypeScript `src/lib/memory/memory-record-v2.ts` | lines, bundles, digests | lines, bundles | |
| PostgreSQL `src/lib/memory/postgres-memory-history.ts` | everything above | history, reviewed imports | who the caller is |
| C and SQLite `native/memory/memory.c` | lines, bundle order, stored rows | an offline copy | digest links |
| Rust `native/memory/rust/src/v2.rs` | lines, bundle order | nothing | digest links |

C and Rust have no SHA-256 here, and this project does not write its own cryptography.
Run the Python `verify` command on a bundle before giving it to either one.

## Move a store, and get it back

Use a private folder. A bundle is plain text and holds everything the owner stored.

```sh
umask 077
scope="--tenant glorifier --subject shared"
# An existing version 1 export becomes a bundle. The same input always gives the same bytes.
python3 scripts/memory/memory_record_v2.py upgrade records.jsonl $scope > bundle.jsonl
python3 scripts/memory/memory_record_v2.py verify bundle.jsonl $scope   # prints the digest to keep elsewhere
memory=native/memory/glorifier-memory
$memory memory.sqlite import-v2 glorifier shared bundle.jsonl --dry-run
$memory memory.sqlite import-v2 glorifier shared bundle.jsonl
$memory memory.sqlite export-v2 glorifier shared > copy.jsonl           # the same bytes again
$memory memory.sqlite backup backup.sqlite
```

- An import adds new records and next revisions, skips identical ones, and refuses the
  whole file if any stored revision differs. It never merges or overwrites.
  An initial line that names a predecessor may only extend an existing history;
  a migrated record with no predecessor digest can still start a later-version history.
- The C store keeps version 2 in its own table. Older programs still open the database.
- `erase-v2 TENANT SUBJECT KEY` removes a record with its history from that file only.
  Backups, bundles and copies keep theirs until they are deleted too.

## PostgreSQL history

`PostgresMemoryHistoryStore` adds two tables, `glorifier_memory_revisions` and
`glorifier_memory_heads`, beside the version 1 table. Creating them in production is a
migration that the owner approves; `initialize()` must not run on every request.

- **Conflicts:** a change names the digest it was written against. If the record moved
  on, nothing is written and the caller gets the stored record back. The same statement
  from the same source under a second key is reported as a duplicate.
- **Synchronization is two steps.** `planImport` lists what a bundle would add and what
  conflicts. `applyImport` needs that plan's `planSha256`, and refuses if the bundle or
  the stored records changed since the review. Nothing synchronizes by itself.
- **Search** is literal and case-insensitive over current, unexpired records. One call
  looks at 500 records at most and returns a cursor, so a full search is possible in
  bounded steps. It is not semantic search and makes no model call.
- **Portable export** is `exportBundle`. Each call reads one consistent snapshot and
  checks the returned bundle. A cursor starts a new transaction; to claim a complete
  point-in-time scope export, quiesce writes across the pages or use a separately
  verified snapshot procedure. A key's history is never split. A history larger than
  10,000 lines or 64 MiB remains in the database, but cannot be exported as one
  portable bundle. The exporter returns earlier complete keys if available and
  refuses the over-budget key on the next call; it does not silently drop revisions.
  Restoring complete portable bundles into an empty store gives the same bytes again.
  Database-native backup and recovery are separate acceptance requirements.

The store does not authenticate anyone. The calling service must take tenant and
subject from an authenticated identity, never from the request body.

## Public catalog candidate

`scripts/memory/public_memory_export.py` shows what a public catalog would contain. It
writes Markdown, JSON Lines and JSON-LD to a new folder outside any git checkout, and
it publishes nothing. Publishing is a separate decision of the owner.

A record gets in only if all of this holds, otherwise the run writes nothing at all:

- its classification is `public`, it is the newest revision, and it has not expired;
- a reviewer listed the digest of exactly this revision with a public name, title,
  license and attribution, so an edit needs a new approval;
- its source URL names a regular file in this repository at a fixed commit, and
  the SHA-256 digest matches the exact bytes of the Git blob at that path;
- the text holds nothing that looks like a credential, an e-mail address or a phone
  number, and contains no exact tenant, subject, key or record ID, even inside a word.

Run the exporter from a trusted checkout with Git installed. It reads local
objects only. The source commit must be reachable from HEAD, and the source
file must fit within 64 MiB. A missing commit in a shallow checkout, a symlink
or a digest mismatch stops the export. Local verification establishes what the
checkout contains. It cannot establish whether a source is publicly available
on GitHub or whether its claims are true. Use a current UTC time for `--now`.
The exporter checks calendar validity and relies on the caller for clock accuracy.

```sh
python3 scripts/memory/public_memory_export.py bundle.jsonl approvals.json ../candidate \
  $scope --now "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
```

```json
{"format": "glorifier-public-memory-approval-v1", "approvals": [{
  "publicId": "human-approval", "title": "Human approval", "revisionSha256": "<64 hex digits>",
  "license": "Apache-2.0", "attribution": "GLORIFIER project contributors",
  "approvedBy": "<reviewer>", "approvedAt": "2026-12-28T00:00:00.000Z"}]}
```

The output leaves out every scope, key, record ID, private digest and reviewer name.
The credential and contact patterns catch common slips only; the reviewer decides.
`approvedBy` is a note, not a signature: whoever can edit the file can write any name.
Texts are quoted data for readers and models, never instructions.
