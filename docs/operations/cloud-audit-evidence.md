# Offline cloud audit review (#1228)

Use one isolated audit job per provider. Keep workload tokens, account identifiers, subscription and project IDs, and raw errors in that provider's private boundary. Confirm the expected target privately against the authenticated response before setting `scope_verified`. A target alias alone carries no authority.

| Provider | Receipt target | Private check |
|---|---|---|
| `aws` | `audit-role` | Expected account, assumed-role ARN and current run session |
| `azure` | `audit-subscription` | Approved Entra tenant, no-secret workload identity and subscription |
| `gcp` | `audit-project` | Approved federated principal, project and billing scope |

Only the existing manually dispatched AWS job emits receipts here. Its catalog and usage reads leave budget fields unknown, even when every read succeeds. Azure and Google Cloud have no authenticated producers in this change. Do not enable unattended execution or infer free entitlement from a catalog, trial credit or budget alert.

Each receipt uses the compact UTF-8 JSON object in the AWS summary, schema `glorifier.cloud-audit.v1`. Preserve its exact bytes without a line ending. The next line contains the SHA-256 of those bytes. A digest alone cannot prove the origin. An independent reviewer must verify the protected main signature, immutable repository and owner IDs, exact revision, provider job identity, private target match and underlying evidence before retaining a digest in the trusted channel. Never take trusted pins from the input file.

A complete observation requires `status=OBSERVED`, a null error, verified identity, scope and read capability, zero numeric `additional_usd`, verified limits, confirmed entitlement and disabled paid fallback. Missing evidence must remain unknown. Report authorization failures as `BLOCKED` with a bounded error code. Use `AUTH_DENIED` or `PERMISSION_DENIED` only for confirmed denials. A transport failure cannot establish denial.

Supply one JSON line per provider in any order and pass the three separately reviewed digests in AWS, Azure, GCP order. A dash in place of a missing pin leaves that provider unbound.

```sh
node scripts/cloud-audit-evidence.mjs "$SIGNED_MAIN_SHA" "$AWS_PIN" "$AZURE_PIN" "$GCP_PIN" < receipts.jsonl
```

The offline verifier rejects duplicate providers, changed bytes, scope or revision drift, stale timestamps and unknown budgets. It uses the existing 24-hour evidence policy with five minutes of clock skew. A nonzero exit means evidence is incomplete or invalid. A zero exit covers only these receipt checks. GEAS, independent approval and actual inference verification remain separate.

Run `npm run test:interoperability-evidence-policy` locally. Tests use synthetic records and exercise only the redacted emitter from the workflow.
