# GLORIFIER polyglot long-term memory v1 (opt-in)

**Status:** implementation and unit contract tests only; NOT VERIFIED in production. This is an additive memory subsystem. It does not schedule tasks, grant agents privileges, ingest conversations automatically, call models, or deploy infrastructure.

## Architectural boundaries

| Component | Responsibility | Current evidence |
| --- | --- | --- |
| TypeScript / Node.js | Primary server-side memory API (`src/lib/memory/long-term-memory.ts`) | Query-adapter unit tests locally; production NOT VERIFIED |
| PostgreSQL | Durable tenant/subject-keyed records using shared `DATABASE_URL` pool policy | SQL provided; live database migrations, backups and failover NOT VERIFIED |
| Python | Stdlib-only contract validation, read-only v1 snapshot export and offline verification (`scripts/memory/`) | Local contract and snapshot tests passed; no runtime Neural integration |
| C / SQLite | Offline native memory store and backup CLI (`native/memory/`) | Local native CLI tests passed; no PostgreSQL sync or Worker runtime |
| Rust | Bounded offline v1 validation and scoped exact-key index (native/memory/rust/) | Opt-in implementation; build and exact-commit CI required; no database or agent runtime integration |
| Other first-party SDKs | Existing Neural HTTP/JSON clients | No new memory endpoint or memory capability claimed |

The stable cross-language interchange format is `glorifier-memory-v1.schema.json`. The shared contract fixture file is `glorifier-memory-v1-fixtures.json`. TypeScript, Python and the opt-in Rust reader enforce a canonical UTC timestamp representation, strict record fields, bounded UTF-8 values, safe identifiers, four memory categories, explicit provenance, and `NOT VERIFIED` evidence status. The JSON schema describes structure but cannot independently enforce UTF-8 byte size, provenance authenticity, or authorization.

`glorifier-memory-v1-wire-fixtures.json` holds the raw-line rules that a parsed
fixture cannot show. All four readers give the same verdict on the same bytes:

- Text must stay non-blank after both Python's `str.strip()` and JavaScript's
  `String.trim()`; the two differ on U+001C to U+001F, U+0085 and U+FEFF.
- A repeated field is refused, however its name is escaped. In TypeScript, read
  files with `parsePortableMemoryJsonl` (`src/lib/memory/portable-memory-line.ts`):
  after `JSON.parse` alone the repeated field is already gone.
- A line is at most 16 KiB including its line feed, and an empty line holds only
  spaces, tabs or a carriage return.

`scripts/memory/test_memory_line_parity.py` builds the C and Rust programs and sends
identical bytes, including seeded mutations, through all four.

Records with stable IDs, history, classification and restore are described in
[Portable memory records v2](portable-memory-records-v2.md). Version 1 stays supported.
Compacting a context and handing a task to another agent are described in
[Portable checkpoints](portable-checkpoints.md).

The C/SQLite prototype stores records with its own column format. For a private
snapshot, an authorized local operator can map **one** native scope to explicit
tenant and subject identifiers and a category:

```sh
umask 077
python3 scripts/memory/export_native_memory.py memory.sqlite \
  --scope example --tenant example --subject archive --category fact \
  --snapshot private.zip --source-id office-archive
python3 scripts/memory/verify_native_snapshot.py private.zip --expect-source office-archive
```

The exporter opens SQLite read-only and preserves keys, text, source references
and timestamps. Because the native format does not carry the canonical revision
counter, each snapshot record has version 1 and status `NOT VERIFIED`. The
mapper validates table columns and the binary composite key. Stdout refuses
scopes over 1,000 rows and unrepresentable records, without emitting partial
validation results. Use `--snapshot private.zip --source-id office-archive` for a private atomic archive
with `records.jsonl` and an integrity manifest. This mode uses bounded keyset
pages in one SQLite read transaction and caps the `records.jsonl` payload at
64 MiB. The manifest and ZIP metadata add to the total archive size. Verify
without extracting archive members:

```sh
python3 scripts/memory/verify_native_snapshot.py private.zip --expect-source office-archive
```

The source ID is an operator assertion, not an authenticated database identity.
The manifest ties the scoped mapping and JSONL bytes together; a matching digest
does not establish authenticity or truth. To bind all operator context, use
`--expect-config` with a separately trusted JSON object containing exactly
`source_id`, `source_scope`, `tenant_id`, `subject_id`, and `category`. An
independently managed signer can sign the exact manifest bytes under SSH
namespace `glorifier-memory-snapshot-v1`; verify using `--signature`,
`--allowed-signers`, and `--signer` in addition to the trusted configuration.
Do not trust keys or expected configuration supplied by the archive. This
interface does not create keys, grant signing authority, or establish a live signing lane. If publication reports unconfirmed
directory durability, a complete file can already be present. Do not overwrite it;
verify the artifact and confirm persistence after recovery before use. Check
the command's exit status before using its output. The export is not an
authentication boundary, a database backup, or permission to publish. Keep
it out of public catalogs and never use it for automatic synchronization.

A private snapshot's `records.jsonl` can be imported explicitly into one native
scope with the C CLI. This is a manual, bounded operation for an authorized
local operator; it never synchronizes, merges, or overwrites:

```sh
./native/memory/glorifier-memory memory.sqlite import archive example archive fact records.jsonl --dry-run
./native/memory/glorifier-memory memory.sqlite import archive example archive fact records.jsonl
```

The command requires the review-approved `(scope, tenant, subject, category)`
context as positional arguments; every record must match that context exactly
and must be `NOT VERIFIED` with version `1` (the native baseline has no revision
history). Input is canonical `glorifier-memory-v1` JSONL, limited to 1,000
records per invocation and 16 KiB per line. Malformed JSON, duplicate keys,
unknown or missing fields, invalid timestamps, bad UTF-8, NUL bytes, oversized
values and mapping mismatches are rejected with exit code 2 before any write.
A row that already exists with identical value, source and timestamps is an
idempotent no-op; any difference is a conflict that rolls back the whole batch.
Exit code 1 reports I/O or database errors. `--dry-run` validates and reports
counts against an existing database read-only (it does not create a missing
database). Success prints a JSON summary with `validated`, `inserted` (or
`would_insert`) and `already_present`. This does not prove authenticity or
promote evidence status, and does not replace governed PostgreSQL storage.

For records that cannot fit v1, preserve the complete native database with the
existing C `backup` command and verify restoration before attempting a mapping.
Do not truncate, normalize or overwrite those records. No mapper can reconstruct
versions already overwritten by a native update. To preserve historical state
going forward, retain independently verified native backups at approved
checkpoints; full record-level history, automatic synchronization and
PostgreSQL-governed import remain separate work.

## Rust offline reader

The Rust crate reads the **same** portable v1 record format; it is not another
durable database or a replacement for the C/SQLite writer. An authorized
operator can export a native scope with the existing Python tool and validate
the file with the Rust reader (use a private temporary directory and synthetic
data for testing):

```sh
umask 077
private_dir=$(mktemp -d)
python3 scripts/memory/export_native_memory.py memory.sqlite \
  --scope example --tenant example --subject archive --category fact > "$private_dir/records.jsonl" && \
  (cd native && cargo run --locked -p glorifier-memory --bin glorifier-memory-reader -- \
    "$private_dir/records.jsonl" example archive)
```

Keep the temporary directory private and remove it using your approved retention procedure.
The CLI validates the complete export and reports only the validated count on
success. Between records it retains only the bounded set of unique keys;
record content is parsed and validated transiently, then discarded rather
than indexed. The Rust library
`ScopedMemoryIndex::from_reader` validates the whole input before making its
in-memory, case-sensitive exact-key index available. The caller must supply
the independently authorized tenant and subject; a foreign-scope or duplicate
record (even if identical) rejects the whole input. Each line is limited to
16 KiB, each batch to 1,000 records and 16 MiB, including whitespace. This
reader rejects malformed/duplicate JSON fields, unknown or missing fields,
noncanonical timestamps, invalid UTF-8, byte-limit violations and self-promoted
verification status. It conservatively requires content to be nonblank under
both the Python and JavaScript whitespace conventions. Large 64 MiB snapshots
are not supported as a single batch; do not claim complete indexing of them.

Rust processes JSON as data only, with `unsafe` forbidden in the crate's own
code. It does not issue network requests, write databases, perform ZIP
extraction, authorize access, authenticate provenance, verify ZIP signatures,
or integrate memory into Digital Me's live runtime. Use the existing Python
snapshot verifier (including independently trusted configuration and signature
when required) before reading an authorized snapshot's JSONL. Never supply
private exports to untrusted callers. The index disappears on process exit;
the authorized source file remains the durable medium. The CLI assumes the
operator controls the local path and directory; it is not a filesystem sandbox.

The crate reuses Serde and serde_json from the existing Rust SDK ecosystem
without including the SDK's HTTP stack. Build tooling may need the approved
Cargo registry or a pre-populated dependency cache; there is no inference
or provider use at runtime. Capture the resolved dependency graph and review
it before any release. Timings are in [rust-first-core.md](rust-first-core.md).

## Cross-agent synchronization

`scripts/memory/shared_memory_sync.py` lets ChatGPT, Claude, Claude Code, Codex,
Digital Me, GEAS and Dot share one scope without sharing a database credential.
Agents write **proposals**; one operator merges them into an append-only journal:

```sh
umask 077
set -C # refuse overwriting existing exports
sync="python3 scripts/memory/shared_memory_sync.py"
scope="--tenant glorifier --subject shared"
$sync merge journal.jsonl first-proposals.jsonl --create          # once
echo "Text to remember" | $sync propose journal.jsonl $scope --agent codex \
  --key example.key --category fact --source "issue #1468" > codex.jsonl
$sync merge journal.jsonl codex.jsonl claude.jsonl --dry-run      # then without --dry-run
$sync recall journal.jsonl $scope "budget"
$sync brief journal.jsonl $scope > brief.md     # for agents without a shell
$sync export journal.jsonl $scope > records.jsonl                 # memory v1
# Set RECORDED_HEAD to the independently retained SHA-256 head before verifying.
$sync verify journal.jsonl --expect-head "${RECORDED_HEAD:?set the recorded journal head}"
```

- **Conflicts:** `baseSha256` names the exact revision a proposal was written
  against. An edit of a superseded revision is a conflict (exit 3) and the whole
  batch is left unapplied. To resolve it, read the current record and propose again.
- **Deduplication:** replayed proposals and identical content with the same source
  under another key in the same scope and category are no-ops, including updates. Distinct sources
  retain separate records. Existing journal entries with legacy duplicate
  content remain loadable without rewriting their history; all matching current
  keys remain indexed. The no-op rule applies to new proposals, not stored entries.
- **History and recovery:** every revision, its source and its submitting agent
  stay in the journal. Each entry hashes the previous one. Removing entries from
  the end is only detectable with a separately recorded head (`--expect-head`).
  This checks that the head is an ancestor, not that it is the current head;
  record revisions are checked separately.
  If directory synchronization fails after rename, exit 4 reports uncertain
  publication. Reconcile the durable journal head before retrying.
- **Limits:** 1,000 proposal files and records per batch, 1,000 results per
  export, recall or brief, 8 KiB of proposal stdin, 1 KiB per nonempty recall
  query, and a journal capped at 20,000 entries and 64 MiB. The lock serializes
  cooperative writers in a trusted private directory on one local filesystem,
  not across hosts. Do not share journals through a public review branch.
- **Not provided:** authentication of the agent name, encryption, deletion of old
  revisions, a hosted endpoint, or Digital Me runtime integration. The credential
  filter catches common formats only; reviewers must still inspect proposals.
- The C `import` command accepts only version 1 records, so a scope with revised
  records cannot be imported there. TypeScript, Python and Rust read every version.
  Use `import-v2` for records with a history.

Keep a real journal in private storage. This repository is public: never commit
the journal, proposals, exports or briefs here.

## Safety and governance

- This is **not** an HTTP route. Only server-side code with an independently authenticated and authorized tenant/subject may construct the store. Never accept `tenantId` or `subjectId` from an untrusted request without ownership checks.
- A source reference is a claim of origin, **not** proof that the statement is true. All newly written records have status `NOT VERIFIED`; a separate, reviewed verification process is needed before a system may promote confidence. No caller can mark these records `VERIFIED` using this API.
- Keys are unique per `(tenantId, subjectId, memoryKey)`. Writes use insert-if-absent and version-checked compare-and-swap replacements; deletes require the current version. These prevent silent overwrites, not unauthorized access by a caller who already has database credentials.
- Do not put secrets, signing credentials, wallet keys, sensitive personal records, prompts containing credentials, or unredacted conversations into memory. Store only explicitly allowed and minimized data. The data is ordinary PostgreSQL text, not application-level encrypted content.
- Retrieval is exact-key, scoped list, or case-insensitive literal substring search **only over the 500 most recently updated records of the authenticated tenant/subject scope** (not semantic similarity or complete archival search). A MATERIALIZED SQL candidate limit and a matching scope/recency index bound the content scan. Use `get` for full historical exact-key retrieval. Nothing automatically retrieves memory for an LLM context or executes a saved instruction.
- Deletion removes the live row; PostgreSQL WAL, replicas, logs and retained backups are **not** purged automatically. Define backup retention, deletion propagation and restoration controls before storing regulated information.
- Backups, recovery drills, storage retention, operator access restrictions, encryption at rest, schema deployment, and real persistence through restarts are environment responsibilities and remain NOT VERIFIED.
- Cloudflare Workers cannot directly use the Node `pg` driver or the C local executable. A separately reviewed Worker-native authenticated persistence bridge is required for production Worker memory use.

## Usage (server-side Node only, after explicit authorization)

```ts
import { createOptionalPostgresLongTermMemoryStore } from './src/lib/memory/postgres-memory-adapter';

const store = createOptionalPostgresLongTermMemoryStore();
if (store) {
  // Run schema initialization during a controlled migration, not on every request.
  await store.initialize();

  // The invoking service must derive these identifiers from authenticated identity.
  await store.create({
    tenantId: 'glorifier',
    subjectId: 'agent-1',
    memoryKey: 'governance.approvals',
    category: 'decision',
    content: 'Consequential actions require authorized review.',
    sourceRef: 'docs/SECURITY.md',
  });
  const record = await store.get('glorifier', 'agent-1', 'governance.approvals');
  // Returns NOT VERIFIED with a version number and timestamps; no LLM invocation.
}
```

No `DATABASE_URL` means `createOptionalPostgresLongTermMemoryStore()` returns `null` rather than writing process-local fallback memory or silently creating a new pool. When a database is configured, connection failures must be surfaced rather than hidden. The shared pool applies the repository's existing production TLS policy.

## Tests and interchange

```sh
# Native Node.js 24+ TypeScript-transformation test, no package installation needed
node --experimental-transform-types --test \
  src/lib/memory/long-term-memory.test.ts \
  src/lib/memory/portable-memory-line.test.ts \
  src/lib/memory/memory-record-v2.test.ts \
  src/lib/memory/context-compaction.test.ts \
  src/lib/memory/portable-checkpoint.test.ts

# Python 3.12 contract tests use Git for the public catalog fixture
python3 -m unittest discover -s scripts/memory -p 'test_*.py'

# A JSONL file of exported v1 records may be validated offline (no import)
python3 scripts/memory/memory_contract.py records.jsonl

# Rust shared-fixture/limit/scope tests and actual Python native export handoff
(cd native && cargo test --locked -p glorifier-memory --all-targets)
(cd native && cargo build --locked -p glorifier-memory --bin glorifier-memory-reader)
python3 scripts/memory/check_rust_memory_reader.py native/target/debug/glorifier-memory-reader
```

Path-scoped CI performs these contract tests. Only successful GitHub checks at the exact commit are verifiable CI evidence. A real PostgreSQL integration test, live authorization review, migrations/rollback plan, backup restoration exercise, SDK authorization design, and a production deployment approval are separate future gates.

### Offline native restore readback

After making an authorized native backup and restoring a copy to an isolated path,
compare distinct, stable SQLite files using
`python3 scripts/memory/compare_native_restore.py /private/source.db /private/restored.db`.
This opens both files read-only and checks all six native fields byte-for-byte,
including values beyond the portable v1 field limits. A mismatch, unsupported
schema or storage class, or verification-budget exhaustion fails closed. Do not
overwrite a source, compare a database against an alias of itself, or compare
sources that are still receiving writes. `NATIVE_ROWS_MATCH` establishes logical
row equality only, not signer authenticity, data freshness, encrypted recovery,
file-level integrity, or live operational acceptance.

#### Offline native snapshot import planning

`plan_snapshot_import` requires the existing detached manifest signature and
independently trusted snapshot context. For a frozen, authorized caller-provided
memory-v1 destination view, it returns counts only: absent keys are baseline
candidates, equal records after v1 normalization are unchanged, and
any differing existing row is a conflict. The destination view must cover the
intended tenant and subject; the planner cannot establish that the view is
complete or current. It rejects duplicate keys and cross-subject inputs.
This is not a database reader or writer, a runtime authorization or an import
receipt. Applying a plan requires separate authority, a destination lock or
transactional compare-and-set, and durable provenance and replay handling.

### Native revision acceptance limits

The lossless interchange uses a separate private native record tag. It is not
canonical memory-v1 and must not be published. The opt-in revision transaction
preserves an observed baseline and succeeding revisions only. Do not enable
it until GEAS authorizes one writer, retention and deletion are defined, and
legacy direct writers are fenced off. Import planning does not authorize an
import. An encrypted disposable backup rehearsal is not proof of approved
key custody or production recovery.
