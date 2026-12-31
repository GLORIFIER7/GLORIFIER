import { types } from 'node:util';

// Digital Me collaborator registry. Entries describe where each AI is wired into this
// repository; they never grant write access, approval, spending or live execution.
export const INTENTS = Object.freeze(['plan', 'explain', 'fix', 'review']);
export const EVIDENCE_STATES = Object.freeze(['VERIFIED', 'PARTIALLY VERIFIED', 'NOT VERIFIED', 'DEGRADED', 'NOT OBSERVABLE']);
const REPO = 'GLORIFIER7/GLORIFIER';

const entry = (value) => Object.freeze({
  ...value,
  intents: Object.freeze([...value.intents]),
  sources: Object.freeze([...value.sources]),
  credentialEnv: Object.freeze([...value.credentialEnv]),
  writeAuthority: 'none',
  defaultEvidence: 'NOT VERIFIED',
});

export const COLLABORATORS = Object.freeze([
  entry({ id: 'claude', name: 'Anthropic Claude', kind: 'model-provider', providerId: 'anthropic', integration: 'source-integrated',
    intents: INTENTS, credentialEnv: ['ANTHROPIC_API_KEY'],
    sources: ['src/lib/ai/providers/anthropic.ts'] }),
  entry({ id: 'codex', name: 'OpenAI Codex', kind: 'coding-agent', providerId: 'openai', integration: 'source-integrated',
    intents: ['plan', 'fix', 'review'], credentialEnv: [],
    sources: ['digital-me/src/dispatcher-codex-standing-scope.mjs', 'digital-me/src/dispatcher-grant-plan.mjs'] }),
  entry({ id: 'gpt', name: 'OpenAI GPT', kind: 'model-provider', providerId: 'openai', integration: 'source-integrated',
    intents: ['plan', 'explain', 'review'], credentialEnv: ['OPENAI_API_KEY'],
    sources: ['src/lib/ai/providers/openai-compatible.ts', 'src/lib/ai/provider-discovery.ts'] }),
  entry({ id: 'gemini', name: 'Google Gemini', kind: 'model-provider', providerId: 'gemini', integration: 'source-integrated',
    intents: INTENTS, credentialEnv: ['GEMINI_API_KEY'],
    sources: ['src/lib/ai/providers/gemini.ts', '.github/workflows/gemini-pr-review.yml'] }),
  entry({ id: 'nemotron', name: 'NVIDIA NIM / Nemotron', kind: 'model-provider', providerId: 'nvidia', integration: 'source-integrated',
    intents: INTENTS, credentialEnv: ['NVIDIA_API_KEY'],
    sources: ['src/lib/ai/providers/openai-compatible.ts', 'src/lib/ai/provider-discovery.ts'] }),
  // External agents: no adapter in this repository, so they are never selected for execution.
  entry({ id: 'copilot', name: 'GitHub Copilot coding agent', kind: 'coding-agent', providerId: null, integration: 'not-integrated',
    intents: ['fix', 'review'], credentialEnv: [], sources: [] }),
  entry({ id: 'devin', name: 'Devin (Cognition)', kind: 'review-agent', providerId: null, integration: 'advisory-link-only',
    intents: ['review'], credentialEnv: [], sources: [] }),
  entry({ id: 'neon', name: 'Neon PostgreSQL mission ledger', kind: 'data-store', providerId: null, integration: 'source-integrated',
    intents: [], credentialEnv: ['DIGITAL_ME_ADMISSION_DATABASE_URL'], sources: ['.github/workflows/digital-me-coding-plan.yml'] }),
]);

const BY_ID = new Map(COLLABORATORS.map((c) => [c.id, c]));
export const getCollaborator = (id) => BY_ID.get(id) ?? null;

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function denialReason(collaborator, intent, observation) {
  if (!collaborator.intents.includes(intent)) return 'intent-unsupported';
  if (collaborator.integration !== 'source-integrated') return collaborator.integration;
  if (!isRecord(observation)) return 'not-observed';
  const own = (key) => (Object.hasOwn(observation, key) ? observation[key] : undefined);
  if (own('credentialConfigured') !== true) return 'credential-not-configured';
  if (own('paidInferenceRequired') !== false) return 'zero-budget-not-proven';
  if (own('evidence') !== 'VERIFIED') return 'evidence-not-verified';
  return null;
}

// observations: { [collaboratorId]: { credentialConfigured, paidInferenceRequired, evidence } }
// Missing or partial observations fail closed. The result is a routing proposal only.
export function selectCollaborators(intent, observations = {}) {
  if (!INTENTS.includes(intent)) return Object.freeze({ status: 'IGNORED' });
  const obs = isRecord(observations) ? observations : {};
  const selected = [];
  const denied = [];
  for (const collaborator of COLLABORATORS) {
    if (collaborator.kind === 'data-store') continue;
    const observation = Object.hasOwn(obs, collaborator.id) ? obs[collaborator.id] : undefined;
    const reason = denialReason(collaborator, intent, observation);
    if (reason) denied.push({ id: collaborator.id, reason });
    else selected.push(collaborator.id);
  }
  return {
    status: selected.length > 0 ? 'ROUTING_PROPOSAL' : 'NO_ELIGIBLE_COLLABORATOR',
    intent, selected, denied,
    writeIdentity: 'glorifier-digital-me',
    executionAuthorized: false, paidInferenceAuthorized: false, approvalAuthorized: false, mergeAuthorized: false,
  };
}

// Provider-instance routing, inspired by T3 Code's environment/adapter ownership model.
// This is an offline proposal boundary, not a receipt verifier or execution grant.
const SCOPE_FIELDS = Object.freeze(['requesterId', 'missionId', 'environmentId', 'workspaceId', 'revision']);
const INSTANCE_FIELDS = Object.freeze([...SCOPE_FIELDS, 'collaboratorId', 'instanceId', 'intent',
  'capabilityObserved', 'credentialConfigured', 'paidInferenceRequired', 'evidence', 'receiptSha256']);
const NO_AUTHORITY = Object.freeze({
  executionAuthorized: false, paidInferenceAuthorized: false, approvalAuthorized: false, mergeAuthorized: false,
  repositoryWriteAuthorized: false, deploymentAuthorized: false, credentialAccessAuthorized: false,
});
const validId = (v) => typeof v === 'string' && v === v.trim() && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const validDigest = (v, length) => typeof v === 'string' && v.length === length && /^[a-f0-9]+$/.test(v);

// Accept only explicit plain data. Descriptors prevent reading inherited fields,
// getters and proxy hooks; reject extras (including credentials or raw prompts).
function exactData(value, fields) {
  if (types.isProxy(value) || !isRecord(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) ||
      Reflect.ownKeys(value).length !== fields.length) return null;
  const entries = [];
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    entries.push([field, descriptor.value]);
  }
  return Object.fromEntries(entries);
}

function validScope(scope) {
  return scope && SCOPE_FIELDS.every((field) => field === 'revision'
    ? validDigest(scope[field], 40) : validId(scope[field]));
}

/**
 * Plan against observations produced by a trusted verifier for the specified
 * scope and intent. A digest identifies an observation; it does not authenticate
 * one. The caller must verify origin, freshness and scope before invoking this
 * function. No provider, workspace, network, credentials or signer is accessed.
 */
export function selectScopedCollaborators(intent, expectedScope, observations = []) {
  const empty = Object.freeze([]);
  const reject = (reason) => Object.freeze({
    status: 'REJECTED', reason, selected: empty, denied: empty, ...NO_AUTHORITY,
  });
  if (!INTENTS.includes(intent)) return reject('invalid-intent');
  const scope = exactData(expectedScope, SCOPE_FIELDS);
  if (!validScope(scope)) return reject('invalid-scope');
  if (types.isProxy(observations) || !Array.isArray(observations) || observations.length > 128) {
    return reject('invalid-input');
  }

  const instances = new Set();
  const receipts = new Set();
  const selected = [];
  const denied = [];
  for (let i = 0; i < observations.length; i += 1) {
    const observation = exactData(Object.getOwnPropertyDescriptor(observations, String(i))?.value, INSTANCE_FIELDS);
    if (!observation || !validScope(observation) ||
        !validId(observation.collaboratorId) || !validId(observation.instanceId) ||
        !INTENTS.includes(observation.intent) || !validDigest(observation.receiptSha256, 64) ||
        !EVIDENCE_STATES.includes(observation.evidence) ||
        !['capabilityObserved', 'credentialConfigured', 'paidInferenceRequired'].every((key) =>
          typeof observation[key] === 'boolean')) {
      return reject('invalid-observation');
    }
    // Never return a partially valid batch or another mission's instance IDs.
    if (observation.intent !== intent || SCOPE_FIELDS.some((field) => scope[field] !== observation[field])) {
      return reject('scope-mismatch');
    }
    const { collaboratorId, instanceId, receiptSha256 } = observation;
    if (instances.has(instanceId)) return reject('duplicate-instance');
    if (receipts.has(receiptSha256)) return reject('duplicate-receipt');
    instances.add(instanceId);
    receipts.add(receiptSha256);

    const collaborator = getCollaborator(collaboratorId);
    const reason = !collaborator ? 'unregistered-collaborator'
      : collaborator.kind === 'data-store' ? 'not-an-agent'
        : denialReason(collaborator, intent, observation) ||
          (observation.capabilityObserved ? null : 'capability-not-observed');
    if (reason) denied.push(Object.freeze({ collaboratorId, instanceId, reason }));
    else selected.push(Object.freeze({ collaboratorId, instanceId, receiptSha256 }));
  }
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const byInstance = (a, b) => compare(a.collaboratorId, b.collaboratorId) || compare(a.instanceId, b.instanceId);
  // Deterministic order without locale-dependent collation.
  return Object.freeze({
    status: selected.length ? 'ROUTING_PROPOSAL' : 'NO_ELIGIBLE_COLLABORATOR',
    intent, scope: Object.freeze(scope),
    selected: Object.freeze(selected.sort(byInstance)), denied: Object.freeze(denied.sort(byInstance)),
    writeIdentity: 'glorifier-digital-me', ...NO_AUTHORITY,
  });
}

// The GitHub adapter supplies fresh metadata independently of the review
// request. Recheck against the current head before presenting stored links.
// No credential, fetch, grant or approval is part of this advisory result.
export function devinReviewLink(input, readback) {
  const fields = ['repository', 'pullNumber', 'headSha'];
  const request = exactData(input, fields);
  const current = exactData(readback, [...fields, 'visibility']);
  if (!request || current?.visibility !== 'public' ||
      !fields.every(key => request[key] === current[key])) return null;
  const { repository, pullNumber, headSha } = request;
  if (repository !== REPO || !Number.isSafeInteger(pullNumber) || pullNumber <= 0 ||
      !validDigest(headSha, 40)) return null;
  return Object.freeze({
    url: `https://devinreview.com/${REPO}/pull/${pullNumber}`,
    pullNumber, headSha, advisory: true, approval: false, evidence: 'NOT VERIFIED',
  });
}

// Native, dependency-free transport compaction for collaborator evidence sets.
// A receipt digest is an identifier, not proof that its contents were verified.
// Never use these records as selectCollaborators observations or GEAS grants.
export function compactCollaboratorEvidence(input) {
  const version = '1.0.0';
  const reject = (reason) => Object.freeze({ status: 'REJECTED', version, reason, executionAuthorized: false });
  // This boundary accepts plain data only, not executable reflection hooks.
  if (types.isProxy(input) || !Array.isArray(input) || input.length > 256) return reject('invalid-input');
  const inputLength = input.length;
  const fields = ['collaboratorId', 'intent', 'revision', 'receiptSha256', 'evidence'];
  const unique = new Map();
  const canonical = [];
  for (let index = 0; index < inputLength; index += 1) {
    const item = Object.getOwnPropertyDescriptor(input, String(index))?.value;
    if (types.isProxy(item) || !isRecord(item)) return reject('invalid-record');
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (Reflect.ownKeys(descriptors).length !== fields.length ||
        !fields.every((field) => Object.hasOwn(descriptors, field) && typeof descriptors[field].value === 'string')) {
      return reject('invalid-record');
    }
    const [collaboratorId, intent, revision, receiptSha256, evidence] = fields.map((field) => descriptors[field].value);
    const collaborator = getCollaborator(collaboratorId);
    if (!collaborator || !collaborator.intents.includes(intent) || !EVIDENCE_STATES.includes(evidence) ||
        revision.length !== 40 || !/^[a-f0-9]{40}$/.test(revision) ||
        receiptSha256.length !== 64 || !/^[a-f0-9]{64}$/.test(receiptSha256)) {
      return reject('invalid-record');
    }
    const key = JSON.stringify([collaboratorId, intent, revision, receiptSha256]);
    const prior = unique.get(key);
    if (prior && prior.evidence !== evidence) return reject('conflicting-evidence');
    const record = prior ?? Object.freeze({ collaboratorId, intent, revision, receiptSha256, evidence });
    if (!prior) unique.set(key, record);
    canonical.push(record);
  }
  const records = Object.freeze([...unique.keys()].sort((left, right) => left < right ? -1 : left > right ? 1 : 0).map((key) => unique.get(key)));
  return Object.freeze({
    status: 'COMPACTED', version, records, inputCount: canonical.length,
    duplicateCount: canonical.length - records.length,
    inputEvidenceBytes: Buffer.byteLength(JSON.stringify(canonical)),
    outputEvidenceBytes: Buffer.byteLength(JSON.stringify(records)),
    executionAuthorized: false,
  });
}
