# REA Reverse-Intelligence Capability Assessment

**Initial assessment:** 2026-11-17<br>
**Offline adapter review:** 2027-01-01<br>
**Upstream:** [morluto/rea](https://github.com/morluto/rea)  
**Package:** [rea-agents](https://www.npmjs.com/package/rea-agents)  
**Upstream license:** MIT (verified from the upstream `LICENSE`)  
**GLORIFIER adoption status:** disabled discovery and offline report review only. Live REA operation remains unverified.

## Decision

Adopt REA as an **optional, owner-authorized, host-side reverse-intelligence source** for GEAS and the engineering fleet. Do not vendor the repository, add `rea-agents` to GLORIFIER's runtime dependencies, or deploy its analysis runtime inside the Cloudflare Worker.

REA's useful contribution is a local MCP/CLI workflow that inspects software artifacts and returns structured, traceable findings. It complements GLORIFIER's existing architecture scanner, evidence model, Autopilot mission controls, and fixed-scope read-only GitHub MCP endpoint. It does not replace any of them.

The implementation covers offline review. Separate owner approval and an isolated trial are still required for any live connection.

## Offline review of saved JavaScript reports

Digital Me now has two advisory entry points. Neither entry point starts a process, opens a path, calls a network service, submits a mission, or grants execution or publication rights.

| Entry point | Input | Output |
|---|---|---|
| [assessReaDiscovery](../../digital-me/src/rea-capability.mjs) | Host observations and a tool catalog for the pinned 7.0.0 release | Disabled, unverified catalog, or observed catalog. Tool names must be unique and contain 1–128 letters, digits, dots, underscores or dashes. |
| [reviewReaEvidence](../../digital-me/src/rea-evidence.mjs) | Trusted host manifest, bytes of one complete record, optional archive bytes | Disabled, rejected, or an observation for review. The evidence state remains `NOT VERIFIED`. |

The reader accepts two exact producer declarations. The discovery pin stays at [7.0.0](https://github.com/morluto/rea/tree/aad8b47f7eea3c2208eeac4baf8d0dff9d3374f4). The [7.1.0](https://github.com/morluto/rea/tree/ec47190da03da0f7022cb23c2f8bcf3c95c120a9) declaration applies only to offline input. These are source revisions. Package registry provenance and live host isolation remain separate checks. Both releases declare Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` for REA. No new package is required for this adapter.

### Host contract

Provide the following arguments to `reviewReaEvidence(host, reportBytes, archiveBytes)` from trusted host code.

1. Construct a plain, exact host manifest outside the untrusted report. Use only own data properties. Set `enabled`, `ownerAuthorized`, `isolationVerified`, `integrityVerified`, `credentialsAbsent`, `networkDisabled` and `zeroCostVerified` to true only on independent evidence. Add `packageVersion`, `sourceSha`, original `observedAt` in UTC with milliseconds, `artifactFormat`, positive `artifactBytes`, `artifactSha256` and `recordSha256`. Obtain expected hashes independently. A declaration is only an input to review. This function cannot authenticate a host.
2. Supply a private Uint8Array or Buffer of the approved UTF-8 JSON record. Use a single complete format-2 record for `analyze_javascript_application`. The host must extract the record from any transport wrapper before pinning its exact bytes. Summaries, pages, bundles, other tools, non-null profiles, linked evidence and record-and-continue results are outside this profile.
3. For `asar`, supply the exact archive bytes. The reader rehashes them without expanding or executing the archive. An archive digest excludes external `.asar.unpacked` files. Independently verify any such companions before relying on results. For `directory`, omit the third argument. Supply an independently obtained REA-compatible inventory root and aggregate byte count. REA records zero bytes for the directory root node itself. A directory receipt is marked `host-inventory-only`. No directory walk occurs.
4. Treat all source paths as inert metadata. The reader bounds the report at 2 MiB, nesting at 40 levels, object members at 60,000 and JSON values at 100,000. Numbers must use the spelling produced by JavaScript `JSON.stringify` and stay within the safe magnitude bound. This rejects negative zero, exponent underflow, rounding aliases and alternate spellings such as `2.0`. The artifact limit is 32 MiB. Reject larger inputs before handing them to this synchronous function. Run outside the request path.

`DISABLED` means the manifest or prerequisites failed. `REJECTED` means the submitted bytes or supported field checks failed. Neither returns a finding. On `REVIEW_ONLY`, the reader projects only bounded facts and derived counts. It drops raw text, labels, paths, graph bodies and recommendations from the producer. The fixed recommendation requests independent comparison with the owned build. Unknown or unsupported coverage wins. Even complete static graphs yield at most partial coverage for the overall application. Missing or empty Electron coverage produces a null IPC count.

The reader recomputes the semantic evidence ID, both graph IDs and selected nested identities. It checks the inventory manifest against the declared graph digest and root, graph links, reference consistency, relation totals, statistics and scope. It does not reconstruct the underlying inventory, perform full upstream schema validation, authenticate the producer, or validate every unprojected field. The resulting `node` passes through GLORIFIER's [evidence input reader](../../src/lib/evidence-input.ts). The returned `observation` is an inert [Autopilot observation](../../src/lib/autopilot-observation-intake.ts) proposal. Persist neither automatically.

The local profile requires matching requested paths in their original order, including repeats. It accepts only referenced semantic evidence contexts, checks artifact identifiers against their digests and requires observed facts to have locations. Candidate relations cannot claim observed resolution. Each retained unknown must appear once in its relation family. Known omitted counts must fit the graph total and add up to that total when every count is known. IPC category counts cannot exceed their parent counts. These consistency checks can reject records that a more permissive reader would accept.

The GLORIFIER reference addresses the redacted projection, including the raw record hash and original observation time. Exact replay is deterministic. Reformatting the JSON or changing a capture timestamp changes the GLORIFIER reference even if the semantic ID stays the same. Never treat a second export as independent corroboration.

### Offline verification

Run `node --test digital-me/test/rea-capability.test.mjs digital-me/test/rea-evidence.test.mjs` on Node 24. The Digital Me suite also discovers both tests. The fixture contains a Python-generated synthetic record for a 93-byte archive holding a single comment. It tests cross-language identifiers and redaction. No live REA operation produced this fixture. The isolated trial in Gate 1 remains open.

The adapter follows the [record identity](https://github.com/morluto/rea/blob/ec47190da03da0f7022cb23c2f8bcf3c95c120a9/src/domain/evidence.ts), [JavaScript producer](https://github.com/morluto/rea/blob/ec47190da03da0f7022cb23c2f8bcf3c95c120a9/src/application/javascript/JavaScriptApplicationEvidence.ts), [artifact identity](https://github.com/morluto/rea/blob/ec47190da03da0f7022cb23c2f8bcf3c95c120a9/src/domain/artifactIdentity.ts) and [relation vocabulary](https://github.com/morluto/rea/blob/ec47190da03da0f7022cb23c2f8bcf3c95c120a9/src/domain/javascript/javascriptSemanticGraphSchemas.ts) at the reviewed revision. See the [upstream MIT notice](rea-MIT.txt). This application adapter stays within the existing Digital Me JavaScript boundary. No native worker, CLI, engine, public endpoint or new core service is included.

## Original 2026-11-17 assessment

The upstream default-branch README, `package.json`, `LICENSE`, and MCP runtime-contract reference were inspected.

The upstream README describes local MCP/CLI analysis of native binaries, JavaScript/Electron applications, websites, .NET assemblies, Android APKs, model artifacts, WASM, EVM bytecode, SQLite databases, recorded network captures, and other formats. Depending on the target, REA uses built-in static inspection or optional third-party engines such as Hopper, Ghidra, IDA, or Kuna. Runtime/browser and device observations have separate host/tool requirements.

The inspected upstream package metadata reports `rea-agents` version `6.9.0`, MIT licensing, and Node.js support `^22.23.4 || ^24.22.1 || >=26.12.1`. GLORIFIER's root package currently declares Node.js `>=24.12.0`. Therefore, the root engine range alone does **not** guarantee a compatible Node 24 runtime for REA. Any future REA sidecar must check the actual runtime and must not silently change GLORIFIER's global Node requirement.

The upstream MCP contract emphasizes complete Evidence records, stable evidence IDs, normalized results, raw provider results when available, retained session bundles, parent-evidence references, and explicit coverage/unknown handling. These are useful design patterns; they are not evidence that GLORIFIER currently implements REA's contracts.

## GLORIFIER capability mapping

| REA capability | Potential GLORIFIER use | Initial boundary |
|---|---|---|
| JavaScript / Electron application analysis | Inspect owned GLORIFIER frontend bundles, source maps, module graphs, IPC boundaries, and release exposure | Analyze build artifacts or owner-supplied copies; do not infer production runtime health |
| Native binary and binary-hardening inspection | Review approved release artifacts for format metadata and mitigation indicators | Static analysis first; do not execute unknown binaries |
| Android APK and signature inspection | Inspect GLORIFIER APK manifests, signing metadata, and package contents | Use only owner-controlled builds and explicitly supplied artifacts |
| WASM / EVM bytecode inspection | Examine deployed or candidate artifacts and compare observed interfaces with declared manifests | Read-only; chain state and ownership require separate trusted RPC/explorer evidence |
| Model-artifact metadata | Inventory approved GGUF / Safetensors files and tensor metadata | No model execution, weight upload, or automatic provider activation |
| HAR / recorded network-capture inspection | Investigate owner-supplied captures for routes, requests, responses, and exposed payloads | Redact credentials and personal data before retention; never capture secrets by default |
| Website/browser observation | Investigate an explicitly authorized test target | Test/staging first; no unapproved probing of third-party systems |
| .NET, firmware, crash, and desktop artifact analysis | Specialized incident and compatibility investigations | Enable per-tool only after host prerequisites and isolation are verified |

## Live integration boundary

1. **Execution location:** run REA as an optional local or isolated host-side process connected to an authorized agent through MCP stdio. Keep it outside the Cloudflare Worker, public API, production request path, and the fixed-scope GitHub MCP server.
2. **Discovery only by default:** register the REA server as unavailable until the owner has installed it, checked the package origin/version, reviewed setup changes, and explicitly enabled the integration. Do not run `npx`, download binaries, install native engines, or modify agent configuration automatically.
3. **Narrow target scope:** accept only caller-supplied artifacts or paths under an explicit, owner-approved workspace allowlist. Resolve paths, reject traversal and symlink escapes, bound file size, archive expansion, output size, runtime, and concurrency. Reject arbitrary URLs and unapproved live targets.
4. **Read-only analysis:** do not enable artifact modification, application control, package installation, shell execution, device mutation, credential access, deployment, or GitHub writes through the REA adapter. Analyze untrusted files in a disposable, unprivileged sandbox with no production secrets and no network egress by default.
5. **Evidence normalization:** preserve REA's original evidence ID and tool/version metadata. Map observations into GLORIFIER's evidence contract with source identity, artifact digest, observation timestamp, analysis profile, coverage, limitations, and redacted excerpts. Keep raw reports as bounded, access-controlled artifacts; do not store whole binaries or sensitive captures in the ordinary mission ledger.
6. **GEAS classification:** label direct parser facts as `observed-fact`; label inferred behavior as `analysis`; label proposed remediations as `recommendation`. A REA output is not by itself independent verification, security certification, source-code equivalence, production-state proof, or authorization to change code.
7. **Governed workflow:** Autopilot may create an investigation mission from a finding. It must not execute a recommended repair merely because REA reported it. Any implementation follows the existing capability authorization, least-privilege, budget, branch-scoped maintenance, test, CI, review, and approval requirements. No automatic merge.

## Evidence contract for a future live adapter

A live adapter should emit a versioned envelope containing at least:

- `schemaVersion`, `producer`, `producerVersion`, `toolName`, and `analysisProfile`;
- `evidenceId` from REA, plus a GLORIFIER evidence reference;
- an opaque artifact reference, artifact type, SHA-256 digest, and byte size;
- `observedAt`, execution environment, and applicable tool/engine versions;
- normalized facts, analysis findings, and recommendations as separate classes;
- coverage state (`complete`, `partial`, or `unknown`), omitted/unavailable facets, and explicit limitations;
- bounded, redacted excerpts and integrity metadata for any retained report.

The adapter must reject malformed or mismatched evidence identities, missing artifact digests, invalid timestamps, unsupported schema versions, and findings that claim broader coverage than the producer reported. Re-reading or paging retained evidence does not turn an old observation into a current live-state check.

## Cost, runtime, and licensing

- The inspected upstream source declares MIT. If GLORIFIER later copies any substantial upstream code, retain the upstream copyright and MIT license notice and review the exact copied files.
- The originally inspected upstream package requires Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`. Use a separately pinned compatible runtime for a sidecar; do not assume every GLORIFIER deployment runtime satisfies it.
- The npm package's MIT license does not make optional native analysis engines, hosted compute, device hardware, or other third-party services free. Review each prerequisite and its license/cost before enabling it.
- Do not add a package dependency or increase baseline install/build size until a concrete use case, dependency audit, supply-chain review, budget impact, and test plan are approved.

## Rollout gates

### Gate 0 — assessment

- Record upstream purpose, license, runtime requirements, capability mapping, and non-adoption boundaries.
- Keep runtime behavior, dependencies, secrets, production routes, and deployment configuration unchanged.

### Gate 1 — isolated proof of capability

- Use one owner-controlled sample artifact (for example, a GLORIFIER test APK or JavaScript build artifact).
- Run REA manually in a disposable, unprivileged environment with no secrets and no network egress.
- Capture the exact package version, command/tool, host runtime, artifact digest, output digest, and limitations.
- Compare the reported facts with an independent existing tool or direct source inspection.
- Record cost, resource use, false positives, and whether the output is useful to GEAS.

### Gate 2 — optional MCP adapter

Proceed only after Gate 1 passes and a separate reviewed change defines the adapter schema, path allowlist, process supervision, timeouts, output bounds, cancellation, data redaction, sandbox profile, observability, and failure behavior. Add focused tests before implementation and run the repository's required checks.

### Gate 3 — bounded Autopilot use

Allow only read-only investigation missions by default. Any proposed source edit remains a separate governed change with exact file preflight, tests, CI, review, and the existing explicit approval boundary.

## Acceptance criteria for future implementation

- REA is disabled and absent from production runtime paths unless explicitly enabled by the owner.
- The adapter can analyze only caller-authorized local artifacts within canonical allowed roots.
- Traversal, symlink escape, oversized files/archives, malformed output, timeouts, cancellation, and subprocess failure are covered by tests.
- No credentials, environment files, private keys, or unrestricted network access are exposed to the analysis process.
- Every normalized finding links to immutable artifact/evidence digests and reports its coverage and limitations.
- Findings never directly authorize code changes, production actions, merges, spending, or deployments.
- No claim of REA integration or verification is made until an isolated end-to-end test passes with inspectable evidence.

## Non-goals

- Replacing GEAS, GATS, the existing evidence ledger, the GitHub adapter, or MCP conformance tests.
- Running an arbitrary reverse-engineering service in the Cloudflare Worker.
- Installing Hopper, Ghidra, IDA, Kuna, JADX, ADB, Frida, or other optional tooling automatically.
- Analyzing software, accounts, networks, devices, or services without authorization.
- Executing unknown binaries or malware, bypassing access controls, extracting secrets, or modifying third-party systems.
- Claiming that a source-code or binary analysis proves the current deployed production state.

## Sources

- [REA repository and upstream README](https://github.com/morluto/rea)
- [REA package metadata](https://github.com/morluto/rea/blob/main/package.json)
- [REA MIT license](https://github.com/morluto/rea/blob/main/LICENSE)
- [REA MCP runtime contracts](https://github.com/morluto/rea/blob/main/docs/reference/mcp-contracts.md)
- [GLORIFIER architecture scanner policy](geas-scan-operations.md)
- [GLORIFIER GEAS reconciliation model](../GEAS-ARCHITECTURE-RECONCILIATION.md)
- [GLORIFIER MCP endpoint assessment](mcp-reference-conformance.md)
- [GLORIFIER Autopilot runtime and execution contract](../../AGENT_RUNTIME.md)
