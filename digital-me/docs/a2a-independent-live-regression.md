# Independent A2A staging regression — owner workflow bootstrap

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
