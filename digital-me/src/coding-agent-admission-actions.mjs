import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const REPO = 'GLORIFIER7/GLORIFIER';
const OWNER = 'github:32674233';
const API = 'https://api.github.com/repos/' + REPO;
const COMMAND_PREFIX = '/glorifier propose ';
const idPattern = /^[1-9][0-9]{0,15}$/;
const isId = value => Number.isSafeInteger(value) && value > 0;
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && value.length === 40;
const sameBot = (left, right) => left?.id === right.id && left.type === 'Bot' && left.login === right.login;

function allowedBotIds(value) {
  if (typeof value !== 'string' || value.length > 544) return new Set();
  const ids = value.split(',');
  if (ids.length > 32 || ids.some(id => !idPattern.test(id) || id.trim() !== id || !isId(Number(id)))) return new Set();
  const unique = new Set(ids);
  return unique.size === ids.length ? unique : new Set();
}

function authenticatedProposal(env, event) {
  const actor = event?.sender;
  const body = event?.comment?.body;
  if (env.DIGITAL_ME_AGENT_INTAKE_ENABLED !== 'true' || env.GITHUB_REPOSITORY !== REPO ||
      env.GITHUB_EVENT_NAME !== 'issue_comment' || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_RUN_ATTEMPT !== '1' || !isSha(env.GITHUB_SHA) ||
      event?.action !== 'created' || event.repository?.full_name !== REPO ||
      actor?.type !== 'Bot' || !isId(actor.id) || typeof actor.login !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\[bot\]$/.test(actor.login) ||
      actor.login.toLowerCase() === 'glorifier-digital-me[bot]' ||
      actor.login !== env.GITHUB_TRIGGERING_ACTOR || String(actor.id) !== env.GITHUB_ACTOR_ID ||
      !allowedBotIds(env.DIGITAL_ME_AGENT_ALLOWED_BOT_IDS).has(String(actor.id)) ||
      !sameBot(event.comment?.user, actor) || !isId(event.comment.id) ||
      event.issue?.state !== 'open' || !isId(event.issue.number) || !event.issue.pull_request ||
      typeof body !== 'string' || !body.startsWith(COMMAND_PREFIX)) return null;
  const headSha = body.slice(COMMAND_PREFIX.length);
  if (!isSha(headSha)) return null;
  return { actor, body, commentId: event.comment.id, number: event.issue.number, headSha, base: env.GITHUB_SHA };
}

async function verifyProposal(proposal, token, fetcher) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('ADMISSION_TARGET_FAILED');
  const read = async path => {
    const response = await fetcher(API + path, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!response.ok) throw new Error('Read denied');
    return response.json();
  };
  try {
    const main = await read('/commits/main');
    const comment = await read('/issues/comments/' + proposal.commentId);
    const pr = await read('/pulls/' + proposal.number);
    if (main?.sha !== proposal.base || main.commit?.verification?.verified !== true || main.commit.verification.reason !== 'valid' ||
        comment?.id !== proposal.commentId || comment.issue_url !== API + '/issues/' + proposal.number ||
        !sameBot(comment.user, proposal.actor) || comment.body !== proposal.body ||
        typeof comment.created_at !== 'string' || !Number.isFinite(Date.parse(comment.created_at)) ||
        comment.created_at !== comment.updated_at || pr?.number !== proposal.number || pr.state !== 'open' ||
        !sameBot(pr.user, proposal.actor) || pr.head?.repo?.full_name !== REPO ||
        pr.base?.repo?.full_name !== REPO || pr.base.ref !== 'main' || pr.head.sha !== proposal.headSha) throw new Error('Invalid target');
  } catch {
    // Do not expose response bodies, tokens, or transport diagnostics.
    throw new Error('ADMISSION_TARGET_FAILED');
  }
}

async function openScopedStore(value) {
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.hash ||
      url.searchParams.getAll('sslmode').length !== 1 || url.searchParams.get('sslmode') !== 'verify-full' ||
      [...url.searchParams.keys()].some(key => key !== 'sslmode') || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('Dedicated admission database must use verified TLS');
  }
  url.search = '';
  const { WorkerAutopilotMissionStore } = await import('../../src/lib/autopilot-worker-store.ts');
  const { Client } = await import('pg');
  return new WorkerAutopilotMissionStore({ connectionString: url.toString() }, { requester: OWNER, allowAll: false },
    (dsn, options) => new Client({ connectionString: dsn, ...options, ssl: { rejectUnauthorized: true } }));
}

// This repository-owned Actions adapter accepts a proposal, never an execution grant.
export async function runAdmission({ env, event }, { fetcher = fetch, openStore = openScopedStore, now = () => new Date().toISOString() } = {}) {
  if (env?.DIGITAL_ME_ADMISSION_ENABLED !== 'true') return { status: 'DISABLED' };
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('ADMISSION_TLS_DISABLED');
  const proposal = authenticatedProposal(env, event);
  if (!proposal) return { status: 'IGNORED' };
  await verifyProposal(proposal, env.GITHUB_TOKEN, fetcher);
  const time = now();
  if (typeof time !== 'string' || !Number.isFinite(Date.parse(time)) || new Date(time).toISOString() !== time) {
    throw new Error('ADMISSION_INVALID_CLOCK');
  }
  const { commentId, number, headSha, base, actor } = proposal;
  const idempotencyKey = `github:${REPO}:comment:${commentId}`;
  const id = 'mission-coding-' + createHash('sha256').update(idempotencyKey).digest('hex');
  const objective = JSON.stringify({ schemaVersion: 2, repository: REPO, commentId, intent: 'fix',
    target: { kind: 'pull_request', number, headSha }, sourceSnapshotSha: base, submitter: `github:${actor.id}`, executionAuthorized: false });
  const mission = {
    id, requester: OWNER, idempotencyKey, title: `GitHub proposal #${number}`, objective, status: 'blocked',
    verificationState: 'not-started', version: 1, steps: [], evidenceRefs: [], createdAt: time, updatedAt: time,
    lastError: 'Agent proposal admitted only; independent review and GEAS are required.',
  };
  let stored;
  try {
    const store = await openStore(env.DIGITAL_ME_ADMISSION_DATABASE_URL);
    stored = await store.create(mission);
  } catch {
    throw new Error('ADMISSION_DB_WRITE_FAILED');
  }
  if (stored?.id !== id || stored.requester !== OWNER || stored.idempotencyKey !== idempotencyKey || stored.objective !== objective ||
      !Number.isSafeInteger(stored.version) || stored.version < 1 || !['blocked','queued','planning','executing','completed','failed','cancelled','reconciliation-required'].includes(stored.status)) {
    throw new Error('ADMISSION_LEDGER_READBACK_INVALID');
  }
  return { status: stored.status === 'blocked' && stored.version === 1 ? 'ADMITTED_BLOCKED' : 'ALREADY_ADMITTED',
    missionId: stored.id, missionStatus: stored.status, executionAuthorized: false, publicationAuthorized: false, fullyVerified: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const path = process.env.GITHUB_EVENT_PATH;
    if (!path || statSync(path).size > 1024 * 1024) throw new Error('Missing or oversized event');
    const result = await runAdmission({ env: process.env, event: JSON.parse(readFileSync(path, 'utf8')) });
    const output = JSON.stringify(result);
    console.log(output);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Agent proposal admission\n\n`' + output + '`\n');
  } catch {
    console.error('Agent proposal admission not confirmed. Reconcile the immutable comment ID before retrying.');
    process.exitCode = 1;
  }
}
