# Rust-first native core engineering policy

Founder directive GLR-RUST-FIRST-ARCHITECTURE-001 (2026-12-24). Applies to new core infrastructure. No additional expenditure, live deployment, grant, or migration authority is conveyed by this document. Preserve stable existing implementation and polyglot contracts.

## Language boundaries

- **Rust** is the default for new core execution workers, agent lifecycle, process containment, cancellation/resource accounting, durable memory, GEAS and CDAL verification, MCP/A2A/COORD/1 processing, high-performance networking, storage, caching, data/serialization, telemetry, credential boundaries, integrity/signature verification, local inference integration, CLI, WebAssembly, and compute services. Use established cryptographic libraries; no custom primitives. `unsafe` is forbidden in the native workspace by default. A necessary exception requires documented invariants, isolation, targeted tests, security review, and eligible independent approval; do not suppress the workspace gate casually.
- **TypeScript/JavaScript** remains suitable for application orchestration, UI, business logic, provider/HTTP adapters and Cloudflare Worker integration.
- **Python** remains suitable for ML, training and evaluation, scientific computing, analytics and research automation.
- **C/C++** remains appropriate for existing stable native components, hardware/GPU integration and established interoperability libraries.
- **PostgreSQL** remains the authoritative transactional persistence and audit store; other stores keep existing approved roles.

Exceptions for new core must record component, scope, alternate language, reason, alternatives, comparable metrics, risk and rollback, exact revision and independent reviewer. No blanket exception or wholesale rewrite. Separate approvals still apply to grants, credentials, protected paths, deployment and operational acceptance.

## Current foundation

`native/Cargo.toml` unifies the private `glorifier-memory` and `glorifier-core` crates without changing the separately versioned MIT Neural Rust SDK under `sdk/rust/`. The native lockfile retains existing memory registry dependency pins. `native/rust-toolchain.toml` pins stable Rust 1.100.1 (official [release announcement](https://blog.rust-lang.org/2026/11/27/Rust-1.100.1/)); run Cargo from `native/` to select the pin. The existing path-scoped polyglot-memory job is extended, not replaced: workspace check/test, core format/Clippy deny warnings, memory reader build and Python parity. Existing memory formatting/Clippy debt must be resolved in a separate reviewed change before widening strict lint gates. The independently released SDK remains out of this workspace and its existing CI unchanged.

`glorifier-core::ExecutionBudget` is a dependency-free local shared cooperative deadline, attempt and retained-output budget; clone handles share limits and cancellation, concurrent subtraction is atomic under a mutex and poisoned state fails closed. It does not enforce OS resource limits, terminate a process, persist grants, or authorize side effects. A worker must recheck GEAS authorization and durable reservation at the actual dispatch boundary, propagate cancellation through the existing adapter, and reconcile ambiguous outcomes instead of replaying. It is not yet wired to live Digital Me. Adoption must prove integration and equivalent behavior before replacing the existing path.

```sh
cd native
cargo check --workspace --locked --all-targets
cargo fmt -p glorifier-core --check
cargo clippy --locked -p glorifier-core --all-targets -- -D warnings
cargo test --workspace --locked --all-targets
cargo build --locked -p glorifier-memory --bin glorifier-memory-reader
cargo run --locked --release -p glorifier-core --example budget_benchmark
```

Report test counts, toolchain, exact commit/patch, build/run timing, host architecture, measured CPU/RSS where available, and scope. The benchmark times only two local budget operations per pair across 50 batches of 10,000 pairs. It is not a comparison against a production workload and gives no cost-saving claim. No fixed threshold until a repeatable baseline exists.

## Prioritized migration registry (source inventory at 2b1fc6fc7dad35443b6809c5971f218b0d1d0438)

| Lane | Existing implementation | Next independently verifiable improvement / acceptance gate |
| --- | --- | --- |
| 1 Foundation | `native/memory/rust`, `sdk/rust`, `.github/workflows/polyglot-memory.yml`, `.github/workflows/polyglot-sdk.yml` | Consolidate private workspace, pin toolchain, retain lock checks and parity. Strict core lint gate. Dependency advisory/license evidence, full coverage and cross-platform/toolchain reproducibility remain separate. |
| 2 Durable memory | `native/memory/memory.c`, `native/memory/rust`, `scripts/memory`, `src/lib/memory` | Preserve SQLite/C, shared v1 scope/UTF-8/limits, Python/TS/PG. Compare equal input and output on fixed corpus; crash-consistency/backup/restore and real concurrent transactional tests before write adoption. No silent import. |
| 3 Execution workers | `src/lib/ai/agent-harness.ts`, `src/lib/ai/codex-stdio-adapter.ts`, `src/lib/autopilot-*`, `digital-me/src/mission-dispatcher.mjs` | Integrate bounded local primitive through existing contract only; model-free tests, real process restart, authorized durable receipt and no replay. No competing scheduler. |
| 4 GEAS/CDAL | `src/lib/governance/geas-policy-engine.ts`, `digital-me/src/delegated-authority.mjs`, publication gates | Versioned pure policy evaluation with equivalent fixtures and independent review; keep authoritative authorization and audit ledger. No new grants. |
| 5 Containment | Existing provider transport / execution harness | Isolated subprocess ownership, output backpressure, platform-specific containment, bounded stop and actual enforcement tests. Cooperative cancellation alone is not containment. |
| 6 Protocols | `src/lib/a2a-runtime.ts`, `src/lib/a2a-machine-auth.ts`, `src/lib/github-mcp.ts`, `digital-me/src/coordination-envelope.mjs` | Preserve requester/attempt fencing, schema/version and wire interoperability; offline deterministic differential tests; separate official #471 acceptance. |
| 7 Networking/storage | `src/lib/db/postgres.ts`, model/network modules | Wait for active #1524 SQL batch review. Real PostgreSQL isolated fixtures, no production mutation; no duplicated authoritative store. |
| 8 AI/computation | `services/neural/app`, existing provider adapters | Retain Python research/inference and provider-neutral contract; benchmark identical model/data/resource cap only after authorized zero-cost access. |
| 9 Other | Remaining services and SDKs | Review actual risk/performance need; keep working code by default. #1525 active SDK transport review is excluded. |

Source inventory: 1,529 tracked paths; 356 TS, 60 TSX, 273 MJS, 110 Python, 29 SQL, 13 JS, five Rust, seven Solidity, one C, and standalone SDKs in multiple languages. This is an exact tree inventory, not line-by-line security assessment. Existing Rust memory reader is read-only and scope-bound, not a native transactional engine. Neither live operation, full cross-platform toolchain coverage, independent security approval nor benchmark superiority follows from compiling this workspace. No known performance baseline on equivalent production workloads; establish fixed fixture digests, warm/cold repeated runs, throughput, latency percentiles, errors, recovery, CPU, RSS, binary and compilation size/time, and actual attributable cost where available before selecting migrations. Record failures and skips separately. The protected signed review process and rollback to prior authoritative implementation are required.

## Measured: reading memory bundles (lane 2, 2026-12-29)

`scripts/memory/benchmark_readers.py` checks the same seeded memory v2 bundle with each
reader. Median of 15 runs after warm-up, x86_64 at 2.1 GHz, Rust 1.100.1 release build,
Node 22.24.0, Python 3.13.18. The 10,000-record file has SHA-256 `17ec0d2e6f343269f5d182998528ee464dd7fcde956d97d7d91055c8ce436fa4`.

| Records | Size | Inside Node (TypeScript) | Rust count-only, started from Node | Rust count-only program | C program | Python program |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 9 KiB | 0.5 ms | 3.4 ms | 1.9 ms | 2.1 ms | 43.3 ms |
| 200 | 175 KiB | 6.0 ms | 4.7 ms | 3.2 ms | 4.6 ms | 59.4 ms |
| 1,000 | 896 KiB | 26.8 ms | 9.7 ms | 7.6 ms | 15.0 ms | 112.5 ms |
| 10,000 | 8,975 KiB | 262.7 ms | 61.2 ms | 58.8 ms | 136.8 ms | 712.8 ms |

Separately measured operation (not a reader timing):

| Records | Operation | Median |
| ---: | --- | ---: |
| 10,000 | Python SHA-256 of each split line (`digestsAloneMs`) | 17.5 ms |

The 10,000-record fixture uses distinct version-1 memory keys. The standalone
line-hashing measurement does not measure revision-link verification, and cannot
be included in or subtracted from any reader timing. TypeScript returns the
records, Python verifies the bundle, Rust only counts records, and C also looks
each record up in SQLite. These are not equivalent workloads.

**Decision: nothing moves to Rust now.**

- The reader timings measure different work and include different process
  startup costs; they do not establish a cross-language speedup on equivalent
  verification. There is also no application bundle-read path yet.
- Removing duplicate line parsing in the TypeScript reader was a reported
  same-path optimization (about 395 ms to 260 ms for the largest row); this is
  separate from the cross-reader timings.
- Keep the Rust count-only reader available as an extra check. It cannot
  replace the Python `verify` command until it checks digests, which needs the
  `sha2` crate and an approved manifest and lockfile change.

Revisit migration when an application bundle-read workload exists and the
candidate readers have equivalent verification, result and process-boundary
contracts. Benchmark them on the same input, including fixtures with revision
chains, and independently compare their outputs before using the timings to
justify replacement.

**Next candidate: process supervision (lanes 3 and 5).** The application code under
`src/` starts no programs. Digital Me does, and its time limit stops only the first one:
after a test run is cut off, a helper that the test started, or a test file that ignores
the stop signal, keeps running (reproduced on Node 22.24.0). Repair that in the existing
code first, by stopping the whole process group. A Rust supervisor is worth measuring
against that repaired version, not against today's.
