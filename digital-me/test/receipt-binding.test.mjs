import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { projectVerifiedEvidence, RECEIPT_BINDING_REASONS } from '../src/receipt-binding.mjs';
import { canonical, readbackHost, readbackRole, runReceiptReadback } from '../src/receipt-readback-entry.mjs';
import { recipeId as codexRecipeId, recipePaths as codexRecipePaths } from '../src/dispatcher-scheduler-evidence-recipe.mjs';

const base = 'c'.repeat(40), head = 'e'.repeat(40), merge = 'f'.repeat(40), digest = 'a'.repeat(64);
const later = '9'.repeat(40);
const id = 'mission-coding-' + 'd'.repeat(64);
const url = `postgresql://${readbackRole}:p%40ss@${readbackHost}/glorifier?sslmode=verify-full`;
const row = () => ({ id, requester: 'github:32674233', status: 'completed', version: 6,
  verificationState: 'pending-external-evidence', updatedAt: '2026-12-14T09:47:01.123Z', evidenceRefs: [],
  dispatcher: { phase: 'merged-reconciled', base, head, pr: 1452, digest, recipeId: 'scheduler-evidence-exact-name',
    grantId: 'digital-me-grant-' + 'd'.repeat(64), attempts: 1, mergeSha: merge, provenance: [] } });
const env = () => ({ GITHUB_REPOSITORY: 'GLORIFIER7/GLORIFIER', GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_SHA: base, GITHUB_RUN_ID: '77', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_ACTOR_ID: '32674233',
  GITHUB_TRIGGERING_ACTOR: 'GLORIFIER7', DIGITAL_ME_RECEIPT_MISSION_ID: id, DIGITAL_ME_DISPATCHER_DATABASE_URL: url });

// A real readback result from the production readback code, with an offline row reader.
async function realReadback(mutateRow = () => {}) {
  const r = row(); mutateRow(r);
  return runReceiptReadback(env(), { readMissionRow: async (_o, missionId) => ({ id: missionId, payload: r }) });
}
// Test-only: a receipt body that carries attribution, re-digested so the hash covers it.
function withReceipt(readback, edit) {
  const receipt = structuredClone(readback.receipt); edit(receipt);
  const receiptCanonical = canonical(receipt);
  return { ...readback, receipt, receiptCanonical,
    receiptSha256: createHash('sha256').update(receiptCanonical).digest('hex') };
}
const attributed = (readback, collaboratorId = 'codex', intent = 'fix') =>
  withReceipt(readback, (receipt) => { receipt.attribution = { collaboratorId, intent }; });
const claimFor = (readback, extra = {}) => ({ collaboratorId: 'codex', intent: 'fix', revision: head,
  receiptSha256: readback.receiptSha256, evidence: 'VERIFIED', ...extra });
const opts = (expectedRevision = head) => ({ expectedRevision });
const reasonOf = (result) => (result.status === 'REJECTED' ? result.reason : result.status);

test('T1 exact binding without attribution stops at ATTRIBUTION_UNKNOWN', async () => {
  const rb = await realReadback();
  assert.equal(rb.status, 'RECEIPT_READBACK');
  const result = projectVerifiedEvidence(claimFor(rb), rb, opts());
  assert.deepEqual(result, { status: 'REJECTED', version: '1.0.0', reason: 'ATTRIBUTION_UNKNOWN', executionAuthorized: false });
  assert.ok(Object.isFrozen(result));
  assert.equal(result.projection, undefined);
});

test('T2 digest-covered attribution yields a frozen, null-prototype projection with listed keys only', async () => {
  const rb = attributed(await realReadback());
  const result = projectVerifiedEvidence(claimFor(rb), rb, opts());
  assert.equal(result.status, 'PROJECTED');
  assert.equal(result.executionAuthorized, false);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.projection));
  assert.equal(Object.getPrototypeOf(result.projection), null);
  assert.deepEqual(Object.keys(result.projection), ['repository', 'missionId', 'revision', 'receiptSha256',
    'readbackSourceSha', 'readbackRunId', 'collaboratorId', 'intent']);
  assert.equal(result.projection.receiptSha256, rb.receiptSha256);
  assert.equal(result.projection.readbackSourceSha, base);
  assert.ok(!('evidence' in result.projection), 'caller evidence state is never copied');
});

test('T3-T5 digest, revision and repository mismatches are named', async () => {
  const rb = attributed(await realReadback());
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb, { receiptSha256: 'b'.repeat(64) }), rb, opts())), 'DIGEST_MISMATCH');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb, { revision: later }), rb, opts(later))), 'REVISION_MISMATCH');
  const otherRepo = withReceipt(rb, (receipt) => { receipt.repository = 'someone/else'; });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(otherRepo), otherRepo, opts())), 'REPOSITORY_MISMATCH');
  const noHead = withReceipt(rb, (receipt) => { delete receipt.dispatcher.head; });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(noHead), noHead, opts())), 'REVISION_MISMATCH');
});

test('T6-T7 attribution present but for another collaborator or intent', async () => {
  const rb = await realReadback();
  const other = attributed(rb, 'claude', 'fix');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(other), other, opts())), 'COLLABORATOR_MISMATCH');
  const review = attributed(rb, 'codex', 'review');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(review), review, opts())), 'INTENT_MISMATCH');
});

test('T8 a binding for an older revision is STALE_EVIDENCE', async () => {
  const rb = attributed(await realReadback());
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), rb, opts(later))), 'STALE_EVIDENCE');
});

test('T9 anything but a successful, self-consistent readback is VERIFIER_UNVERIFIED', async () => {
  const rb = attributed(await realReadback());
  const cases = [
    { ...rb, status: 'RECEIPT_NOT_FOUND' },
    { ...rb, status: 'RECEIPT_ID_MISMATCH' },
    { ...rb, readOnly: false },
    { ...rb, receiptCanonical: rb.receiptCanonical + ' ' },
    { ...rb, receiptSha256: 'b'.repeat(64) },
    { ...rb, missionId: 'mission-coding-' + 'e'.repeat(64) },
    { ...rb, sourceSha: 'not-a-sha' },
    withReceipt(rb, (receipt) => { receipt.requester = 'github:1'; }),
  ];
  for (const bad of cases) {
    assert.equal(reasonOf(projectVerifiedEvidence(claimFor(bad), bad, opts())), 'VERIFIER_UNVERIFIED');
  }
  const notFound = await runReceiptReadback(env(), { readMissionRow: async () => null });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), notFound, opts())), 'VERIFIER_UNVERIFIED');
});

test('T10 the requester is never treated as attribution', async () => {
  const rb = await realReadback();
  // The owner requested the mission; that does not say which collaborator did the work.
  for (const collaboratorId of ['claude', 'codex', 'gpt']) {
    const intent = collaboratorId === 'gpt' ? 'review' : 'fix';
    assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb, { collaboratorId, intent }), rb, opts())), 'ATTRIBUTION_UNKNOWN');
  }
  const malformed = withReceipt(rb, (receipt) => { receipt.attribution = { collaboratorId: 'codex', intent: 'fix', extra: 1 }; });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(malformed), malformed, opts())), 'ATTRIBUTION_UNKNOWN');
  const unknown = withReceipt(rb, (receipt) => { receipt.attribution = { collaboratorId: 'someone', intent: 'fix' }; });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(unknown), unknown, opts())), 'ATTRIBUTION_UNKNOWN');
});

test('T11 when several checks fail, the earliest in the fixed order wins', async () => {
  const rb = attributed(await realReadback());
  const bad = { ...withReceipt(rb, (receipt) => { receipt.repository = 'x/y'; }), readOnly: false };
  const claim = claimFor(rb, { receiptSha256: 'b'.repeat(64), revision: later });
  assert.equal(reasonOf(projectVerifiedEvidence(claim, bad, opts(later))), 'VERIFIER_UNVERIFIED');
  const repo = withReceipt(rb, (receipt) => { receipt.repository = 'x/y'; });
  assert.equal(reasonOf(projectVerifiedEvidence(claim, repo, opts(later))), 'REPOSITORY_MISMATCH');
  assert.equal(reasonOf(projectVerifiedEvidence(claim, rb, opts(later))), 'DIGEST_MISMATCH');
  assert.deepEqual(RECEIPT_BINDING_REASONS.slice(0, 3), ['MALFORMED', 'VERIFIER_UNVERIFIED', 'REPOSITORY_MISMATCH']);
});

test('T12 malformed claims, options and inputs are MALFORMED', async () => {
  const rb = attributed(await realReadback());
  const claims = [
    claimFor(rb, { receiptSha256: rb.receiptSha256.toUpperCase() }),
    claimFor(rb, { receiptSha256: rb.receiptSha256.slice(1) }),
    claimFor(rb, { revision: head.toUpperCase() }),
    claimFor(rb, { revision: head.slice(1) }),
    claimFor(rb, { evidence: 'APPROVED' }),
    claimFor(rb, { intent: 'deploy' }),
    { ...claimFor(rb), grant: true },
    null, [], 'claim',
  ];
  for (const claim of claims) assert.equal(reasonOf(projectVerifiedEvidence(claim, rb, opts())), 'MALFORMED');
  for (const o of [undefined, null, {}, { expectedRevision: head.toUpperCase() }, { expectedRevision: head, extra: 1 }]) {
    assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), rb, o)), 'MALFORMED');
  }
  for (const r of [undefined, null, [], 'readback']) {
    assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), r, opts())), 'MALFORMED');
  }
});

test('T13 inputs are left byte-identical', async () => {
  const rb = attributed(await realReadback());
  const claim = claimFor(rb);
  const o = opts();
  const before = JSON.stringify([claim, rb, o]);
  projectVerifiedEvidence(claim, rb, o);
  assert.equal(JSON.stringify([claim, rb, o]), before);
  assert.ok(!Object.isFrozen(claim) && !Object.isFrozen(rb.receipt));
});

test('T14 identical inputs always give identical results', async () => {
  const rb = attributed(await realReadback());
  const first = projectVerifiedEvidence(claimFor(rb), rb, opts());
  for (let i = 0; i < 5; i += 1) assert.deepEqual(projectVerifiedEvidence(claimFor(rb), rb, opts()), first);
  const plain = await realReadback();
  assert.deepEqual(projectVerifiedEvidence(claimFor(plain), plain, opts()), projectVerifiedEvidence(claimFor(plain), plain, opts()));
});

test('getters, proxies and custom prototypes are refused without being invoked', async () => {
  const rb = attributed(await realReadback());
  let touched = 0;
  const getterReadback = { ...rb };
  Object.defineProperty(getterReadback, 'receipt', { enumerable: true, get() { touched += 1; return rb.receipt; } });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), getterReadback, opts())), 'MALFORMED');
  const nested = structuredClone(rb);
  Object.defineProperty(nested.receipt.dispatcher, 'head', { enumerable: true, get() { touched += 1; return head; } });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), nested, opts())), 'MALFORMED');
  const getterOptions = {};
  Object.defineProperty(getterOptions, 'expectedRevision', { enumerable: true, get() { touched += 1; return head; } });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), rb, getterOptions)), 'MALFORMED');
  assert.equal(touched, 0);
  const handler = { get() { touched += 1; return undefined; }, ownKeys() { touched += 1; return []; } };
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), new Proxy(rb, handler), opts())), 'MALFORMED');
  assert.equal(reasonOf(projectVerifiedEvidence(new Proxy(claimFor(rb), handler), rb, opts())), 'MALFORMED');
  assert.equal(touched, 0);
  class Receipt {}
  const custom = { ...rb, receipt: Object.assign(new Receipt(), rb.receipt) };
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), custom, opts())), 'MALFORMED');
  const sparse = structuredClone(rb);
  sparse.receipt.evidenceRefs = new Array(3);
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), sparse, opts())), 'MALFORMED');
});

test('attribution outside the hashed text never projects (receipt edited, digest kept; own __proto__ key)', async () => {
  const rb = await realReadback();
  const smuggled = structuredClone(rb);
  smuggled.receipt.attribution = { collaboratorId: 'codex', intent: 'fix' }; // canonical text and hash unchanged
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(smuggled), smuggled, opts())), 'VERIFIER_UNVERIFIED');
  // JSON.parse creates an own "__proto__" key; it must not become a prototype or vanish from the hash.
  const parsed = JSON.parse(JSON.stringify(rb).replace('"schemaVersion":1,',
    '"schemaVersion":1,"attribution":{"__proto__":{"collaboratorId":"codex","intent":"fix"}},'));
  assert.ok(Object.hasOwn(parsed.receipt.attribution, '__proto__'));
  const rehashed = withReceipt(parsed, () => {});
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rehashed), rehashed, opts())), 'MALFORMED');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(parsed), parsed, opts())), 'MALFORMED');
});

test('binding checks run before attribution, in the documented order', async () => {
  const rb = await realReadback(); // no attribution: would end at ATTRIBUTION_UNKNOWN if bindings held
  const otherRepo = withReceipt(rb, (receipt) => { receipt.repository = 'x/y'; });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(otherRepo), otherRepo, opts())), 'REPOSITORY_MISMATCH');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb, { receiptSha256: 'b'.repeat(64) }), rb, opts())), 'DIGEST_MISMATCH');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), rb, opts(later))), 'STALE_EVIDENCE');
  // Revision and staleness both fail: the revision binding is checked first.
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb, { revision: later }), rb, opts(head))), 'REVISION_MISMATCH');
  assert.deepEqual(RECEIPT_BINDING_REASONS, ['MALFORMED', 'VERIFIER_UNVERIFIED', 'REPOSITORY_MISMATCH', 'DIGEST_MISMATCH',
    'REVISION_MISMATCH', 'STALE_EVIDENCE', 'ATTRIBUTION_UNKNOWN', 'COLLABORATOR_MISMATCH', 'INTENT_MISMATCH']);
});

test('every readback field check is enforced', async () => {
  const rb = attributed(await realReadback());
  const badMission = 'mission-coding-x';
  const cases = [
    { ...rb, fullyVerified: true },
    { ...rb, fullyVerified: 'false' },
    { ...rb, runId: 'run-77' },
    { ...rb, runId: 77 },
    withReceipt({ ...rb, missionId: badMission }, (receipt) => { receipt.missionId = badMission; }),
    withReceipt(rb, (receipt) => { receipt.schemaVersion = 2; }),
  ];
  for (const bad of cases) assert.equal(reasonOf(projectVerifiedEvidence(claimFor(bad), bad, opts())), 'VERIFIER_UNVERIFIED');
  // A registered collaborator with an intent it does not support is not attribution.
  const unsupported = attributed(await realReadback(), 'gpt', 'fix');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(unsupported, { collaboratorId: 'claude' }), unsupported, opts())),
    'ATTRIBUTION_UNKNOWN');
});

test('deep or oversized readbacks are refused before they are read in full', async () => {
  const rb = attributed(await realReadback());
  let deep = { leaf: true };
  for (let i = 0; i < 12; i += 1) deep = { deep };
  const tooDeep = withReceipt(rb, (receipt) => { receipt.extra = deep; });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(tooDeep), tooDeep, opts())), 'MALFORMED');
  const wide = withReceipt(rb, (receipt) => { receipt.evidenceRefs = Array.from({ length: 5000 }, (_v, i) => `ref-${i}`); });
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(wide), wide, opts())), 'MALFORMED');
  const manyKeys = { ...rb, ...Object.fromEntries(Array.from({ length: 5000 }, (_v, i) => [`k${i}`, i])) };
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), manyKeys, opts())), 'MALFORMED');
});

// End to end: a real readback of an admitted Codex proposal mission.
const codexCommentId = 987654321, codexHead = '1'.repeat(40), codexSource = '2'.repeat(40);
const codexKey = `github:GLORIFIER7/GLORIFIER:comment:${codexCommentId}`;
const codexId = 'mission-coding-' + createHash('sha256').update(codexKey).digest('hex');
async function codexReadback() {
  const payload = { ...row(), id: codexId, idempotencyKey: codexKey, title: 'GitHub proposal #1500',
    objective: JSON.stringify({ schemaVersion: 2, repository: 'GLORIFIER7/GLORIFIER', submitter: 'github:199175422',
      intent: 'fix', executionAuthorized: false, target: { kind: 'pull_request', number: 1500, headSha: codexHead },
      commentId: codexCommentId, sourceSnapshotSha: codexSource }) };
  payload.dispatcher = { ...payload.dispatcher, codexScope: { missionId: codexId, sourceSha: codexSource, proposalNumber: 1500,
    proposalHead: codexHead, commentId: codexCommentId, submitter: 'github:199175422', recipeId: codexRecipeId,
    paths: [...codexRecipePaths], maximumCostMicrousd: 0, candidateDigest: 'a'.repeat(64) } };
  return runReceiptReadback({ ...env(), DIGITAL_ME_RECEIPT_MISSION_ID: codexId },
    { readMissionRow: async (_o, missionId) => ({ id: missionId, payload }) });
}

test('a real Codex proposal readback projects codex/fix, and only that', async () => {
  const rb = await codexReadback();
  assert.equal(rb.status, 'RECEIPT_READBACK');
  const result = projectVerifiedEvidence(claimFor(rb), rb, opts());
  assert.equal(result.status, 'PROJECTED');
  assert.equal(result.projection.collaboratorId, 'codex');
  assert.equal(result.projection.intent, 'fix');
  assert.equal(result.projection.missionId, codexId);
  assert.equal(result.executionAuthorized, false);
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb, { collaboratorId: 'claude' }), rb, opts())), 'COLLABORATOR_MISMATCH');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb, { intent: 'review' }), rb, opts())), 'INTENT_MISMATCH');
  assert.equal(reasonOf(projectVerifiedEvidence(claimFor(rb), rb, opts(later))), 'STALE_EVIDENCE');
});
