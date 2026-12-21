// Offline, read-only binding of one compacted collaborator evidence claim to one
// receipt readback produced by receipt-readback-entry.mjs. It answers a narrow
// question: does this claim name the same receipt, repository and revision that the
// readback reports, and does the digest-covered receipt attribute it to the same
// collaborator and intent? It never grants, approves, dispatches or authorizes.
//
// Trust boundary: this pure function checks internal consistency and binding only.
// It cannot prove where the readback object came from; callers must take it from
// the owner-dispatched readback on signed main. Attribution is read only from the
// canonical receipt body, so it is covered by receiptSha256. The receipt builder adds
// it only for missions that passed the dispatcher's Codex path; owner-lane readbacks
// stop at ATTRIBUTION_UNKNOWN by design.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { compactCollaboratorEvidence, getCollaborator } from './agent-capabilities.mjs';
import { canonical } from './receipt-readback-entry.mjs';

export const RECEIPT_BINDING_VERSION = '1.0.0';
// Fixed check order: the first failing check decides the result.
export const RECEIPT_BINDING_REASONS = Object.freeze([
  'MALFORMED', 'VERIFIER_UNVERIFIED', 'REPOSITORY_MISMATCH', 'DIGEST_MISMATCH', 'REVISION_MISMATCH',
  'STALE_EVIDENCE', 'ATTRIBUTION_UNKNOWN', 'COLLABORATOR_MISMATCH', 'INTENT_MISMATCH',
]);

const REPO = 'GLORIFIER7/GLORIFIER';
const OWNER = 'github:32674233';
const SHA = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const MISSION = /^mission-coding-[a-f0-9]{64}$/;
const MAX_DEPTH = 8;
const MAX_NODES = 4096;

const UNSAFE = Symbol('unsafe');

// Copies plain JSON data without running getters, proxies or custom prototypes.
// Anything else makes the whole value unsafe; nothing is coerced or stringified.
// Copied objects have no prototype, and an own "__proto__" key is refused, so a
// key can never change what canonical() hashes or what a later read resolves to.
function plainCopy(value, budget, depth = 0) {
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES || depth > MAX_DEPTH) return UNSAFE;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : UNSAFE;
  if (typeof value !== 'object' || types.isProxy(value)) return UNSAFE;
  const keys = Reflect.ownKeys(value);
  if (budget.nodes + keys.length > MAX_NODES) return UNSAFE; // before reading any descriptor
  const field = (key) => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !Object.hasOwn(d, 'value') || !d.enumerable) return UNSAFE;
    return plainCopy(d.value, budget, depth + 1);
  };
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return UNSAFE;
    const length = Object.getOwnPropertyDescriptor(value, 'length').value;
    if (keys.length !== length + 1) return UNSAFE; // sparse arrays and extra keys
    const out = [];
    for (let i = 0; i < length; i += 1) {
      const item = field(String(i));
      if (item === UNSAFE) return UNSAFE;
      out.push(item);
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return UNSAFE;
  const out = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' || key === '__proto__') return UNSAFE;
    const item = field(key);
    if (item === UNSAFE) return UNSAFE;
    out[key] = item;
  }
  return out;
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (v, key) => (isObject(v) && Object.hasOwn(v, key) ? v[key] : undefined);

function frozenNull(fields) {
  return Object.freeze(Object.assign(Object.create(null), fields));
}

const reject = (reason) => Object.freeze({
  status: 'REJECTED', version: RECEIPT_BINDING_VERSION, reason, executionAuthorized: false,
});

// Attribution must be exactly { collaboratorId, intent } inside the canonical receipt.
function readAttribution(receipt) {
  const a = own(receipt, 'attribution');
  if (!isObject(a)) return null;
  const collaboratorId = own(a, 'collaboratorId');
  const intent = own(a, 'intent');
  if (Object.keys(a).length !== 2 || typeof collaboratorId !== 'string' || typeof intent !== 'string') return null;
  const collaborator = getCollaborator(collaboratorId);
  if (!collaborator || !collaborator.intents.includes(intent)) return null;
  return { collaboratorId, intent };
}

// claim: one record in compactCollaboratorEvidence's shape (untrusted).
// readback: the JSON result of runReceiptReadback (status RECEIPT_READBACK).
// options: { expectedRevision } — the 40-hex revision the caller is evaluating now.
export function projectVerifiedEvidence(claim, readback, options) {
  // 1. MALFORMED: reuse the compactor's validated, proxy-free record boundary.
  const compacted = compactCollaboratorEvidence([claim]);
  if (compacted.status !== 'COMPACTED' || compacted.records.length !== 1) return reject('MALFORMED');
  const c = compacted.records[0];
  const opts = plainCopy(options, { nodes: 0 });
  const expectedRevision = own(opts, 'expectedRevision');
  if (!isObject(opts) || Object.keys(opts).length !== 1 || typeof expectedRevision !== 'string' ||
      !SHA.test(expectedRevision)) return reject('MALFORMED');
  const r = plainCopy(readback, { nodes: 0 });
  if (!isObject(r)) return reject('MALFORMED');

  // 2. VERIFIER_UNVERIFIED: only a successful, read-only, self-consistent readback counts.
  const receipt = own(r, 'receipt');
  const receiptCanonical = own(r, 'receiptCanonical');
  const receiptSha256 = own(r, 'receiptSha256');
  const sourceSha = own(r, 'sourceSha');
  const runId = own(r, 'runId');
  const missionId = own(r, 'missionId');
  // fullyVerified is always false from today's readback; any other value is an unknown signal.
  if (own(r, 'status') !== 'RECEIPT_READBACK' || own(r, 'readOnly') !== true ||
      own(r, 'fullyVerified') !== false || !isObject(receipt) || own(receipt, 'schemaVersion') !== 1 ||
      typeof sourceSha !== 'string' || !SHA.test(sourceSha) ||
      typeof runId !== 'string' || !/^\d{1,20}$/.test(runId) ||
      typeof missionId !== 'string' || !MISSION.test(missionId) || own(receipt, 'missionId') !== missionId ||
      own(receipt, 'requester') !== OWNER ||
      typeof receiptSha256 !== 'string' || !HEX64.test(receiptSha256) ||
      typeof receiptCanonical !== 'string' || receiptCanonical !== canonical(receipt) ||
      createHash('sha256').update(receiptCanonical).digest('hex') !== receiptSha256) {
    return reject('VERIFIER_UNVERIFIED');
  }

  // 3-6. Binding checks against the digest-covered receipt.
  if (own(receipt, 'repository') !== REPO) return reject('REPOSITORY_MISMATCH');
  if (c.receiptSha256 !== receiptSha256) return reject('DIGEST_MISMATCH');
  const head = own(own(receipt, 'dispatcher'), 'head');
  if (typeof head !== 'string' || !SHA.test(head) || c.revision !== head) return reject('REVISION_MISMATCH');
  if (c.revision !== expectedRevision) return reject('STALE_EVIDENCE');

  // 7-9. Attribution. The requester is never used in place of a collaborator.
  const attribution = readAttribution(receipt);
  if (!attribution) return reject('ATTRIBUTION_UNKNOWN');
  if (attribution.collaboratorId !== c.collaboratorId) return reject('COLLABORATOR_MISMATCH');
  if (attribution.intent !== c.intent) return reject('INTENT_MISMATCH');

  // The caller's evidence state is never copied: it is a claim, not a finding.
  return Object.freeze({
    status: 'PROJECTED', version: RECEIPT_BINDING_VERSION, executionAuthorized: false,
    projection: frozenNull({
      repository: REPO, missionId, revision: c.revision, receiptSha256,
      readbackSourceSha: sourceSha, readbackRunId: runId,
      collaboratorId: attribution.collaboratorId, intent: attribution.intent,
    }),
  });
}
