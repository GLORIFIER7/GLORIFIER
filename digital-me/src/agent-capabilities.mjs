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

// Advisory Devin Review link for a public GLORIFIER PR (#1070). The URL is PR-scoped, not
// SHA-pinned: headSha records the head the caller observed. No fetch, no credentials;
// findings are untrusted input and never a GitHub approval.
export function devinReviewLink(input) {
  if (!isRecord(input)) return null;
  const { repository, pullNumber, headSha } = input;
  if (repository !== REPO || !Number.isSafeInteger(pullNumber) || pullNumber <= 0 ||
      typeof headSha !== 'string' || !/^[a-f0-9]{40}$/.test(headSha)) return null;
  return {
    url: `https://devinreview.com/${REPO}/pull/${pullNumber}`,
    pullNumber, headSha, advisory: true, approval: false, evidence: 'NOT VERIFIED',
  };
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
