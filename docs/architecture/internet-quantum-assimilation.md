# Internet knowledge assimilation and hybrid classical–quantum computing

**Status:** offline source candidate. No deployment, crawler activation, paid inference,
QPU access, hardware execution, automatic memory ingestion, or quantum advantage is
established. Additional external service expenditure: USD 0.

## Canonical placement

Extend the existing GEAS architecture model, not a parallel architecture:

- Internet Discovery Fabric / World Graph: identify public or expressly permissioned
  information sources and resources; registry presence is not trust or access.
- GEAS Architecture Scientist: curated official source observations, provenance,
  independent claim reviews and architecture-drift findings.
- Digital Me: bounded offline preparation of knowledge candidates and local
  classical computation; SkillHub remains the existing skill evaluation and
  release authority for any future promotion. No new scheduler, database,
  provider router, signer, or authorization authority.
- Polyglot long-term memory (#1468): existing tenant/subject-scoped storage and
  retrieval under authorized callers. Derived notes are data, never commands.
- AI CEO / Specialist Council / Autopilot: future capability-scoped orchestration
  through the existing mission ledger, not an alternative execution service.
- MCP and A2A: existing authenticated tool and task contracts; future explicit
  capability registration is required before any exposure.
- GEAS / COORD/1: signed source publication, independent test and review,
  authorization, provenance, cost limits, and truthful verification states.

## Internet assimilation

The Internet is heterogeneous, changing and partly inaccessible. Target incremental,
measurable coverage of selected useful sources, not universal copying or control.

| Source family | Eligible knowledge | Acquisition boundary |
|---|---|---|
| Standards bodies | protocol constraints, architecture and security standards | authoritative versions and permitted access |
| Open-source projects | reusable patterns, tests, workflows and code | pinned revision, license and dependency review via SkillHub |
| Research repositories | methods, benchmark results and original summaries | distinguish preprints from verified findings; rights review |
| Official provider documentation | API contracts, compute capability and service limits | version, date, plan and eligibility; no automatic provider activation |
| Public datasets and crawl indexes | selected records with documented provenance | record-level rights, privacy, bounded samples; not a license to scrape everything |
| Permissioned user resources | authorized, scoped knowledge | independent tenant access and retention policy |

### Federated world-knowledge catalog

`world-knowledge-sources.json` is the initial extensible **reference-only** catalog.
The initial 34 curated entry points across twelve knowledge domains include
Google developer, cloud and research resources; Microsoft Learn and Research;
AWS and Amazon Science; IBM Documentation, Redbooks and Research; and Alibaba
Cloud and DAMO Academy, plus public investor relations for all five ecosystems
(Alphabet for Google). Other seeds cover research literature, biomedical
citations, public standards, general knowledge, education, economics,
agriculture, corporate filings, patents, earth science and public statistics.
Eight additional reference-only entry points checked on 2026-12-29 (OpenAI, Anthropic, Meta, IBM Quantum/Qiskit, Google Quantum AI/Cirq, Amazon Braket, Azure Quantum and MIT OpenCourseWare) expand the catalog to 42. This is reference registration only, not ingestion, license clearance, provider availability or QPU eligibility. The catalog is not a mirror or universal index. The baseline reference check remains 2026-12-22;
individual pages, datasets, API access, rights, claims and regional availability
must be assessed independently during acquisition. In particular preprints,
research indexes, and links to third-party full text are not equivalent to
validated findings or rights to reproduce the linked material.

`digital-me/src/world-knowledge.mjs` extends the existing candidate primitive:

- `listWorldKnowledgeSources()` lists immutable references; a supported domain
  argument filters them locally. This supports review and source selection, not
  a live network search. New ecosystems are added through reviewed catalog
  changes, maintaining unique source IDs, canonical HTTPS entry points and
  exact-origin/path scope boundaries. The initial catalog is capped at 256
  references and 128 KiB; larger inventories need reviewed partitioning.
- `prepareRegisteredKnowledgeCandidate(input)` accepts the same five fields as
  the native candidate function. It rejects unknown identities, noncanonical
  URLs and references outside the registered origin/path. For an accepted
  observation it retains the native unverified memory candidate and attaches
  reference metadata, including the catalog version and digest of its exact
  bytes. Scope matching does not authenticate the source or authorize access.
  This offline matcher intentionally accepts literal canonical paths only.
  It rejects all percent-encoded URLs, even otherwise valid in-scope paths (for
  example, a page title with an encoded space). It does not decode or normalize
  such paths to infer scope. Queries and fragments are also rejected. Sources
  needing those forms or other hosts require a separately reviewed contract. Redirect handling belongs
  to the future acquisition adapter, not this offline matcher.
- `prepareRegisteredKnowledgeBatch(observations)` accepts up to 32 observations
  and up to 2 MiB total source bytes (the existing per-document 256 KiB ceiling
  still applies). It refuses an invalid batch without a partial result,
  groups repeated candidate keys and preserves every supplied observation
  timestamp. The representative candidate is the first in input order; the
  timestamps are unverified claims, not authenticated receipts. The output
  retains no raw source bytes and authorizes neither persistence nor execution.

Federate on demand: select relevant catalog references, acquire bounded content
using a separately authorized adapter, record provenance and rights, distill
original notes, quarantine candidate batches, and admit only independently
reviewed records through the existing scoped memory contract. Re-read source
versions when needed; keep links and digests instead of storing whole corpora.
Use existing Architecture Watch, the Internet Discovery Fabric and GEAS rather
than adding a competing crawler or scheduler. Preserve language, jurisdiction,
version, publication date and uncertainty in independently reviewed notes.
New source families, including permissioned private data, require explicit
rights and tenant scope. Do not bypass paywalls, logins, quotas or crawler
preferences. Catalog listing is not evidence of live connectivity or access.

Example offline fixture (not content acquired from Microsoft):

```js
import { listWorldKnowledgeSources, prepareRegisteredKnowledgeCandidate }
  from './digital-me/src/world-knowledge.mjs';
const sources = listWorldKnowledgeSources('technology');
const candidate = prepareRegisteredKnowledgeCandidate({
  sourceId: 'microsoft-learn',
  sourceUrl: 'https://learn.microsoft.com/en-us/docs/',
  observedAt: '2026-12-22T00:00:00.000Z',
  sourceBytes: Buffer.from('synthetic fixture, not a fetched page'),
  note: 'Original synthetic example note.',
});
// candidate.evidence === 'NOT VERIFIED'; no fetch or memory write.
```

Focused contract test: `node --test digital-me/test/world-knowledge.test.mjs`.
The existing Digital Me test suite discovers it automatically. A production
research service still needs authorized, isolated and rate-limited acquisition,
trusted source receipts and rights classification, scoped memory admission,
independent verification, and restart/recovery tests. No provider APIs or
third-party services are enabled by the catalog.

The proposed offline pipeline is:
1. Existing GEAS/discovery workers propose source observations from reviewed lists.
2. A separately authorized acquisition adapter applies access restrictions, source
   terms, RFC 9309 crawler preferences, quotas, exact-host/redirect/DNS policy,
   content-type and byte limits, timeouts, and private-network blocking. A
   robots.txt rule is not access authorization. No new fetcher is installed here.
3. For already acquired permitted bytes, call
   `prepareInternetKnowledgeCandidate` with a source ID, canonical HTTPS reference,
   UTC observation timestamp, Buffer and original operator-authored note. The
   helper caps byte and note sizes, hashes source and note, constructs a stable
   content key and returns a memory-shaped candidate. It does not retain the raw
   source bytes, automatically extract or summarize content, validate licensing
   or provenance authenticity, establish truth, or authenticate scope. URL
   validation is for metadata only, not SSRF protection. Do not provide private
   content, tokens, sensitive URLs or personal information.
4. Keep candidates quarantined, not public. GEAS must independently authenticate
   source observations, rights and claim reviews, check sensitivity and
   authenticate tenant/subject and write capability. Its admission consumer may
   then use the existing memory store create path with that trusted scope, not
   overwrite an existing record or promote its verification state. Candidate
   keys deduplicate identical source/byte/note combinations; source timestamps
   are observations and require separate trusted evidence retention. The note
   and all retrieved data remain potentially adversarial throughout retrieval.
5. Evaluate information quality, precision, freshness, accepted versus rejected
   candidates, deduplication, resource use, and authorized coverage by source
   family. No paid model call or unbounded embedding/indexing job. Preserve
   reproducible evidence and versioned rollback.

Steps 1 and 4–5 refer to existing systems and future integration, not implemented
end-to-end by this patch. This helper intentionally has no external side effects.
No unsupervised corpus training, model weight extraction or universal knowledge
claim is permitted.

## Computing

Use the existing compute abstraction for CPU/classical workloads, isolated
workers, future accelerators, and optional specialized quantum backends.
Quantum hardware is not a replacement for classical compute or Internet
retrieval. Use a classical comparison for each proposed algorithm and never
claim speedup from simulation.

| Capability | Current candidate / gate |
|---|---|
| Ideal local qubit simulation | implemented offline; source tests needed on reviewed PR |
| Quantum gates and circuits | H, X, Y, Z, S, T, CX, initialized to basis zero |
| Measurement | final exact-to-floating-point probability distribution; no shot sampling, actual measurement, noise, hardware credentials or full quantum language support |
| Vendor-neutral circuit exchange | evaluate OpenQASM 3 as a future boundary; current JSON gate subset is not an OpenQASM parser |
| Qiskit Aer / Cirq | candidates for independently checked differential tests, not installed or invoked by this patch |
| Real QPU providers | unverified; no submission adapter, network calls or fallback |
| Hybrid algorithms | investigate small optimization/simulation experiments and compare classical baselines before any hardware plan |
| Post-quantum readiness | inventory key exchange, signatures, transport, dependencies and archives; assess FIPS 203/204/205 compatibility and migration in separate reviewed work |

`simulateQuantumCircuit({qubits, gates})` executes locally using two bounded
Float64Array state vectors, no dependencies or arbitrary code execution.
Qubit 0 is the least-significant basis bit; probabilities have indices 0 through
2^n-1. Maximum 10 qubits and 128 gates. State vector allocation is at most 16 KiB
(excludes result and JavaScript overhead). This deliberately small noiseless
simulator scales exponentially and offers no quantum advantage. Results include
a canonical input digest, norm, backend identity, bounded resource count, and
explicit no-hardware/no-provider/no-spend flags. Independent verification and
actual runtime authorization remain external to this function.

Example offline Bell circuit:

```js
import { simulateQuantumCircuit } from './digital-me/src/knowledge-compute.mjs';
const result = simulateQuantumCircuit({
  qubits: 2,
  gates: [{ op: 'H', target: 0 }, { op: 'CX', control: 0, target: 1 }],
});
// probabilities approximately [0.5, 0, 0, 0.5], not hardware samples.
```

## Acceptance sequence and source provenance

1. Run the new focused test via `node --test digital-me/test/knowledge-compute.test.mjs`.
   It is discoverable by the existing Digital Me suite; no new CI workflow.
2. Run existing complete Digital Me, lint, build and relevant GEAS regressions
   on exact source revision in a full checkout. Obtain independently eligible
   review and Digital Me-signed publication; never bypass protection.
3. Only after review, wire trusted acquisition/memory admission and bounded
   offline compute through existing capability authorization, mission ledger and
   isolated workers. Prove scope, stable deduplication, restart/recovery,
   cost, prompt-injection resistance and independent circuit comparison.
4. Evaluate optional OpenQASM-compatible adapters on pinned offline fixtures.
   Real QPU trial requires separate explicit authorization, authenticated
   provider and independently proven hard non-billable limits, controlled egress,
   cancellation, bounded jobs and verified receipts. Unknown cost or authorization
   denies the operation. No account provisioning or paid resources.
5. Review cryptographic inventory and migration compatibility; no key rotation,
   credential changes or changes to existing signing rules in this candidate.

Reference material reviewed on 2026-12-21 (references are not source-code imports
or proof of GLORIFIER integration):

- IETF RFC 9309: https://www.rfc-editor.org/rfc/rfc9309.html
- OpenQASM 3.0 specification: https://openqasm.com/versions/3.0/intro.html
- IBM Quantum local simulation mode: https://quantum.cloud.ibm.com/docs/en/ibm-quantum-compute/local-testing-mode
- Google Cirq circuit simulation: https://quantumai.google/cirq/simulate
- NIST PQC standards: https://csrc.nist.gov/News/2024/postquantum-cryptography-fips-approved
