# Independent A2A staging regression — owner workflow bootstrap

> **Current entry point:** [.github/workflows/a2a-independent-live-regression.yml](../../.github/workflows/a2a-independent-live-regression.yml) is already installed. Its existing protected, owner-dispatched workflow does not require Digital Me, its signer, or its scheduler. The bootstrap and credential-provisioning instructions below are historical, not instructions to recreate the workflow or rotate working credentials. See the [interoperability gap register](../../docs/architecture/interoperability-gap-register.md) for current evidence and release gates.

The pinned upstream TCK remains unchanged. Its official failure result must not be replaced by this separate capability probe. This probe sends fresh messages, tests actual advertised deterministic operations, asserts precise JSON-RPC errors and terminal rejection of unauthorized blocking intake, checks cancellation, and denies redirects and foreign artifact URLs. It does not prove general-purpose agent execution, full A2A compliance, or cross-principal isolation over the live endpoint. The last requires a separately provisioned verifier principal; the local staging tests already exercise isolation.

Run only when reviewing a materially changed staging release, not hourly. Each successful run consumes nine persistent staging receipts (eight tasks and one direct response), up to 40 HTTP requests. The task inventory gate is conservative but cannot count direct-message receipts; exhaustion fails closed. Do not erase storage to obtain a green test. No automatic retries, new paid services, credential rotation, or production deployment.

The existing reviewed proposal publisher intentionally denies workflow-file paths. After the source proposal has been independently reviewed and merged through the signed publisher, the owner must create the following workflow at `.github/workflows/a2a-independent-live-regression.yml` through the normal owner-signed review route. Do not weaken the publisher or branch protections. The workflow uses the same protected environment and concurrency group as official TCK; it checks the selected release label but does not independently attest Cloudflare's executable digest. Compare the active deployment to the signed source before running. No workflow is installed by merging this document.

```yaml
name: A2A — independent staging live regression
on:
  workflow_dispatch:
    inputs:
      expected_agent_version:
        description: Exact deployed staging Agent Card version
        required: true
        default: '0.2.5-staging'
        type: string
permissions:
  contents: read
concurrency:
  group: a2a-tck-staging-conformance
  cancel-in-progress: false
jobs:
  independent-regression:
    if: github.repository == 'GLORIFIER7/GLORIFIER' && github.ref == 'refs/heads/main' && github.actor_id == '32674233' && github.triggering_actor == 'GLORIFIER7' && github.run_attempt == 1
    runs-on: ubuntu-latest
    timeout-minutes: 8
    environment: a2a-tck-staging
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: ${{ github.sha }}
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1
        with:
          node-version: '24'
          package-manager-cache: false
      - name: Verify runner without live credentials
        run: node --test src/staging/a2a-staging-live.test.mjs
      - name: Independent authenticated staging regression
        env:
          EXPECTED_AGENT_VERSION: ${{ inputs.expected_agent_version }}
          GLORIFIER_A2A_LIVE_VERIFY: 'true'
          GLORIFIER_A2A_TCK_STAGING_HOST: ${{ vars.GLORIFIER_A2A_TCK_STAGING_HOST }}
          A2A_TCK_TOKEN: ${{ secrets.GLORIFIER_A2A_TCK_STAGING_BEARER_TOKEN }}
          CF_ACCESS_CLIENT_ID: ${{ secrets.GLORIFIER_A2A_TCK_CF_ACCESS_CLIENT_ID }}
          CF_ACCESS_CLIENT_SECRET: ${{ secrets.GLORIFIER_A2A_TCK_CF_ACCESS_CLIENT_SECRET }}
        run: node src/staging/a2a-staging-live.mjs
```

Evidence: a successful live run emits a fixed, sanitized JSON summary with `officialTck: NOT_EVALUATED` and `crossPrincipalIsolation: NOT_EVALUATED`; failure exits nonzero without dumping request or response contents. The official TCK remains separately required. Issue #471 stays open until independent live and authoritative conformance evidence support closure.

## Bilateral staging identity verification — 2026-12-01

The single-principal live run [46646374266](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46646374266/job/142638613045) succeeded with eight local tests, nine independent live capability groups, 35 HTTP requests and nine new receipts. Runner source `adcb7f7d3b3ad5e0978e78c3e92c04d72bdb085c`; deployed Worker v9, source `51b7fd989e0fbe842723bb36b374412f98e82ddb`, artifact 15481113959. This was not full conformance or cross-principal verification.

The optional bilateral probe extends the same runner. It creates a distinct synthetic task, file artifact and direct response under a second bearer principal using the same message IDs as the primary; verifies independent IDs and exact replay; attempts cross-principal read, cancellation, listing, task/context continuation and artifact retrieval in both directions; confirms each owner's task is unchanged after denied requests; and cancels synthetic queued tasks. The suite checks the verifier's identity through actual authenticated requests. It fails closed on missing, invalid or duplicate credentials and on unexpected disclosure. Up to 64 HTTP requests; 12 new receipts on success (9 primary, 3 verifier). Both principals are subject to the existing storage quotas; no repeated runs or storage resets. Each live run is explicit and owner-authorized.

Provisioning prerequisites:

1. The staging Worker already supports `STAGING_VERIFIER_BEARER_TOKEN`, but deployed v9 has only `STAGING_BEARER_TOKEN`. Provision a separate random 64-character alphanumeric value in a password manager. Do not use the primary token or put any value in code, PRs, logs or chat. Add it as an encrypted secret binding named `STAGING_VERIFIER_BEARER_TOKEN` on **glorifier-a2a-staging only**, preserving all current bindings, the same Durable Object namespace and Access policies. Check budget and verify active binding readback. Do not rotate existing credentials.
2. Store that same verifier value in protected GitHub environment `a2a-tck-staging` as secret `GLORIFIER_A2A_TCK_STAGING_VERIFIER_BEARER_TOKEN`. The existing edge service credentials and primary token remain unchanged. No new permission to production or provider execution is granted.
3. After merging the runner through signed review, update the existing workflow `.github/workflows/a2a-independent-live-regression.yml` via the owner-signed workflow review route. Add the following optional boolean to its existing `workflow_dispatch.inputs`:

```yaml
      verify_cross_principal:
        description: Verify two distinct staging principals
        required: true
        default: false
        type: boolean
```

Add the following two mappings to the **Independent authenticated staging regression** step's existing `env`, leaving the local test step without credentials:

```yaml
          GLORIFIER_A2A_ISOLATION_VERIFY: ${{ inputs.verify_cross_principal }}
          A2A_VERIFIER_TOKEN: ${{ secrets.GLORIFIER_A2A_TCK_STAGING_VERIFIER_BEARER_TOKEN }}
```

The owner-only main guard, exact host, release version, protected environment, concurrency group, action pins, least privileges, timeout and existing credentials remain unchanged. With `verify_cross_principal=true`, a missing verifier is a hard failure, never a single-principal pass. With false, the previous single-principal probe remains unchanged. Only a successful live result containing `crossPrincipalIsolation: PASS` verifies bilateral isolation. Local SQLite results alone do not prove it. Verify deployed source and active binding before execution.

## Upstream TCK reconciliation — 2026-12-01

The pinned official run [46636395977](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46636395977) remains a failed result at 51 passed / 11 failed / 199 skipped / 2 xfailed (60.3%). Do not alter it. The upstream TCK repository confirms the fixture incompatibilities:

- [Issue 202](https://github.com/a2aproject/a2a-tck/issues/202): omitted expected error binding in CORE-SEND-003 and CORE-MULTI-002a. [Merged PR 276](https://github.com/a2aproject/a2a-tck/pull/276), commit `5e6f37c2d38eb3d7684686243c34d365c83df49b`, now declares CONTENT_TYPE_NOT_SUPPORTED_ERROR for CORE-SEND-003, but inspection shows CORE-MULTI-002a remains without an expected-error binding.
- [Issue 229](https://github.com/a2aproject/a2a-tck/issues/229) and [open PR 277](https://github.com/a2aproject/a2a-tck/pull/277): prompt-dependent artifact and direct-message fixtures. [Open PR 268](https://github.com/a2aproject/a2a-tck/pull/268): distinct message IDs. These fixes are not on upstream main as of this checkpoint. Do not branch on test-only message-ID prefixes, fabricate result contents, relax conflicting-replay rejection, skip scored cases, or rewrite the report.
- The current upstream main candidate is exactly one commit ahead of GLORIFIER's pinned `104a7b4ae0d83f65c075e3793e322953a830eaba` and changes 19 files, including HTTP+JSON/gRPC validators and test infrastructure. A reviewed upgrade of the official pin must check the entire upstream diff and compatibility of the transport-only adapter. If independently approved, change **both** the checkout ref and exact HEAD assertion in `.github/workflows/a2a-tck-conformance.yml` to the same accepted immutable upstream revision. Preserve the pinned test content and report all results, including failures and skipped cases. The pin is not changed by this proposal; wait for upstream fixes or a separately reviewed candidate run. Do not automatically use unmerged PR heads as official evidence.

## Remaining interoperability gates

- [External MCP run 46338296918](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46338296918/job/141583658844), source `95ee82cfe57f47d1bad1a94f8a3ddc246e049866`: modern stateless smoke, scoped media/progress, legacy tools-list and independent HTTPS header diagnostic steps passed; official 2026-07-28 requirements failed, raw 99 passed / 63 failed, with 13 unscored scenarios (12 failing) tracked separately. The workflow already offers independent live capability evidence; review exact scored failures and source/deployment provenance before proposing another MCP repair. Do not infer a new scored count by subtracting scenario counts from assertion totals.
- General-purpose autonomous execution is not demonstrated by rendering synthetic A2A artifacts or successfully creating a signed reviewed proposal. The current dispatcher catalog contains only two reviewed repair recipes (`admission-sqlstate-classification` and `dispatcher-receipt-limit`). Expansion requires an actual failing mission, exact source, reviewed recipe, least-privilege GEAS grant, durable execution and independent signed-publication evidence. Do not add arbitrary code execution or self-issue grants.
- Issue #471 remains open. This proposal changes only the verification client, regression tests and documentation; it neither activates the second secret nor modifies the live Worker, official TCK or production MCP. Live execution, official conformance and general-purpose automation remain pending.
