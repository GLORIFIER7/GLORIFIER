# Receipt binding for collaborator evidence (GLR-DM-PROVENANCE-1221)

`digital-me/src/receipt-binding.mjs` exports `projectVerifiedEvidence(claim, readback, { expectedRevision })`.
It is a pure, offline function. It does no I/O, reads no clock, and grants no authority. Every result has
`executionAuthorized: false`.

## Inputs

| Input | Source | Trust |
|---|---|---|
| `claim` | One record in `compactCollaboratorEvidence` shape: `collaboratorId`, `intent`, `revision`, `receiptSha256`, `evidence` | Untrusted. Validated by the compactor's own record boundary. |
| `readback` | The JSON result of `runReceiptReadback` in `receipt-readback-entry.mjs` | Checked for internal consistency only. Callers must take it from the owner-dispatched readback on signed main. |
| `expectedRevision` | The 40-hex revision the caller is evaluating now | Caller-chosen. Used only for staleness. |

The claim goes through the compactor's record boundary (`compactCollaboratorEvidence`), which refuses proxies and
never invokes getters. The options and readback are copied as plain data before anything reads them: getters,
proxies, custom prototypes, own `__proto__` keys, sparse arrays, non-finite numbers, more than 8 levels of nesting
or more than 4,096 values make them `MALFORMED`, and none of them are invoked. Copies have no prototype.

## What the current readback carries (answers to the design's open questions)

Answered from source at `26227e7`:

- **(a) Collaborator and intent in the receipt body:** no. The canonical receipt contains
  `schemaVersion`, `repository`, `missionId`, `requester`, `status`, `version`, `verificationState`, `updatedAt`,
  `dispatcher` (`phase`, `recipeId`, `grantId`, `base`, `head`, `pr`, `digest`, `attempts`, `mergeSha`,
  `provenance`), `evidenceRefs` and `omitted`. Nothing in it names a collaborator or an intent.
- **(b) Verifier success signal:** `status: 'RECEIPT_READBACK'` with `readOnly: true`. The readback
  always reports `fullyVerified: false`; this function never treats that flag as approval.
- **(c) `issuedAt`:** absent. `receipt.updatedAt` is the mission record's update time, not a readback
  time, so time-based staleness stays out of scope. Staleness is by revision only.

## Checks, in fixed order

The first failing check decides the result: `{ status: 'REJECTED', reason }`.

1. `MALFORMED`: the claim fails the compactor boundary, or the options or readback are not plain data.
2. `VERIFIER_UNVERIFIED`: not `RECEIPT_READBACK`, not read-only, `fullyVerified` not exactly `false`,
   `schemaVersion` not 1, wrong requester, malformed or disagreeing mission ids, malformed `sourceSha` or `runId`,
   or `receiptCanonical` / `receiptSha256` do not match the recomputed canonical receipt.
3. `REPOSITORY_MISMATCH`: the receipt is not for `GLORIFIER7/GLORIFIER`.
4. `DIGEST_MISMATCH`: the claim names another receipt.
5. `REVISION_MISMATCH`: the claim's revision is not the receipt's `dispatcher.head`, or the head is absent.
6. `STALE_EVIDENCE`: claim and receipt agree, but on a revision other than `expectedRevision`.
7. `ATTRIBUTION_UNKNOWN`: the receipt body has no well-formed `attribution`. The requester is never
   used in place of a collaborator.
8. `COLLABORATOR_MISMATCH`
9. `INTENT_MISMATCH`

Otherwise the result is `{ status: 'PROJECTED', projection }`, a frozen null-prototype object with
`repository`, `missionId`, `revision`, `receiptSha256`, `readbackSourceSha`, `readbackRunId`,
`collaboratorId` and `intent`. The caller's `evidence` state is never copied.

## Current behavior and the remaining blocker

Attribution is read only from `receipt.attribution` (exactly `{ collaboratorId, intent }`, registry-checked),
so the receipt digest covers it. `buildReceipt` does not emit that field, so **every real readback today ends
at `ATTRIBUTION_UNKNOWN`**. That code still separates "receipt binding holds, attribution unverified" from a
mismatch or stale evidence.

To reach `PROJECTED` in production, a reviewed change must add attribution to the canonical receipt from a
source the dispatcher controls (for example the mission's recipe or grant record). That change touches the
receipt schema and the readback output, so it needs owner and GEAS review. This module does not make it.

Tests: `digital-me/test/receipt-binding.test.mjs` (T1–T14, plus check order, every readback field check,
attribution outside the hashed text, own `__proto__` keys, size limits, and getter, proxy and prototype refusal),
auto-registered by `scripts/digital-me-suite.test.mjs`.
