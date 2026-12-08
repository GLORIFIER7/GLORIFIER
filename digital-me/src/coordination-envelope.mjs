import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Read-only coordination envelope, not a mission or authorization boundary.
// Input must be the trusted GitHub Actions event context, never raw webhook JSON.
const REPO = 'GLORIFIER7/GLORIFIER';
const OWNER_ID = 32674233;
const IGNORED = Object.freeze({ status: 'IGNORED' });
const isId = n => Number.isSafeInteger(n) && n > 0;
const owner = p => p?.id === OWNER_ID && p.type === 'User' && p.login === 'GLORIFIER7';
const baseKeys = ['protocol','message_type','message_id','recipient','target','scope','challenge','execution_authorized','merge_authorized','deployment_authorized','cost_limit_usd'];
const hasExactKeys = (obj, keys) => Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj,k));

export function inspectCoordinationTask(env, event) {
  if (env?.GITHUB_REPOSITORY !== REPO || env.GITHUB_EVENT_NAME !== 'issue_comment' ||
      env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_ACTOR_ID !== String(OWNER_ID) ||
      env.GITHUB_TRIGGERING_ACTOR !== 'GLORIFIER7' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      typeof env.GITHUB_SHA !== 'string' || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) || env.GITHUB_SHA.length !== 40 ||
      event?.repository?.full_name !== REPO || event.action !== 'created' || !owner(event.sender) ||
      !owner(event.comment?.user) || event.issue?.number !== 1034 || event.issue.state !== 'open' ||
      event.issue.pull_request || !isId(event.comment.id) ||
      typeof event.comment.created_at !== 'string' || !Number.isFinite(Date.parse(event.comment.created_at)) ||
      event.comment.created_at !== event.comment.updated_at) return IGNORED;
  const body = event.comment.body;
  // Match the hosted condition's ASCII heading prefix, then require a boundary
  // so a related label (e.g. COORD/10) does not identify this protocol.
  if (typeof body !== 'string' || body.length > 16384 ||
      !/^## GLORIFIER-COORD\/1(?=[ \t]|\r?\n|$)/i.test(body)) return IGNORED;
  const blocks = [...body.matchAll(/^```json\n([\s\S]*?)\n```$/gm)];
  if (blocks.length !== 1) return IGNORED;
  let t;
  try { t = JSON.parse(blocks[0][1]); } catch { return IGNORED; }
  // Pilot format is canonical two-space JSON; rejects duplicate keys and ambiguous encodings.
  if (!t || typeof t !== 'object' || Array.isArray(t) || JSON.stringify(t,null,2) !== blocks[0][1]) return IGNORED;
  if (t.protocol !== 'GLORIFIER-COORD/1' || t.message_type !== 'task' ||
      typeof t.message_id !== 'string' || !/^coord-1034-[0-9]{8}-[0-9]{3}$/.test(t.message_id) || t.message_id.length !== 23 ||
      t.recipient !== 'GLORIFIER Dot' || t.target !== REPO+'#1034' ||
      t.challenge !== t.message_id+'-ack' || t.execution_authorized !== false || t.merge_authorized !== false ||
      t.deployment_authorized !== false || t.cost_limit_usd !== 0) return IGNORED;
  if (t.scope === 'read-only coordination handshake') {
    if (!hasExactKeys(t,[...baseKeys,'related','state']) || t.state !== 'awaiting_ack' ||
        !Array.isArray(t.related) || t.related.length !== 2 || t.related[0] !== 471 || t.related[1] !== 1347) return IGNORED;
  } else if (t.scope === 'read-only unattended delivery and capability probe') {
    if (!hasExactKeys(t,baseKeys)) return IGNORED;
  } else return IGNORED;
  return { status:'COORDINATION_ONLY', protocol:'GLORIFIER-COORD/1', messageId:t.message_id,
    sourceCommentId:event.comment.id, sourceSnapshotSha:env.GITHUB_SHA, principal:`github:${OWNER_ID}`,
    recipient:'GLORIFIER Dot', scope:t.scope, challenge:t.challenge,
    idempotencyKey:`github:${REPO}:comment:${event.comment.id}`,
    independentAgentIdentity:false, unattendedDeliveryVerified:false, executionAuthorized:false,
    mergeAuthorized:false, deploymentAuthorized:false, paidInferenceAuthorized:false };
}

const API = 'https://api.github.com/repos/' + REPO;

// This read-back verifies the source object only. It is not a durable claim or an ACK writer.
export async function verifyCoordinationTask({ env, event, token, fetcher = fetch }) {
  const envelope = inspectCoordinationTask(env, event);
  if (envelope.status !== 'COORDINATION_ONLY') return IGNORED;
  const expected = { body: event.comment.body, time: event.comment.created_at };
  const rejected = reason => ({
    ...envelope, status:'SOURCE_UNVERIFIED', sourceReadbackVerified:false, reason,
  });
  if (typeof token !== 'string' || !token.trim()) throw new Error('Read-only GitHub token required');
  const get = async (path) => {
    const reply = await fetcher(API + path, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!reply.ok) throw new Error('Coordination source read-back failed');
    return reply.json();
  };
  const main = await get('/commits/main');
  if (main?.sha !== envelope.sourceSnapshotSha || main.commit?.verification?.verified !== true ||
      main.commit.verification.reason !== 'valid') return rejected('MAIN_UNVERIFIED');
  const issuePath = '/issues/1034';
  const issue = await get(issuePath);
  if (issue?.number !== 1034 || issue.url !== API + issuePath ||
      issue.state !== 'open' || issue.pull_request) return rejected('ISSUE_CHANGED');
  const comment = await get('/issues/comments/' + envelope.sourceCommentId);
  if (comment?.id !== envelope.sourceCommentId || comment.issue_url !== issue.url ||
      !owner(comment.user) || comment.created_at !== expected.time || comment.updated_at !== expected.time ||
      comment.body !== expected.body) return rejected('COMMENT_CHANGED');
  return {
    ...envelope, sourceReadbackVerified: true,
    sourceBodySha256: createHash('sha256').update(comment.body, 'utf8').digest('hex'),
  };
}

// Existing GitHub issue_comment workflow only. No ACK, state write, grant, or command dispatch.
export async function readCoordinationEvent({ env = process.env, fetcher = fetch } = {}) {
  if (!env.GITHUB_EVENT_PATH) throw new Error('Missing GitHub event file');
  const fd = openSync(env.GITHUB_EVENT_PATH, 'r');
  const max = 1024 * 1024;
  const bytes = Buffer.alloc(max + 1);
  let used = 0;
  try {
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (n === 0) break;
      used += n;
    }
  } finally { closeSync(fd); }
  if (used > max) throw new Error('GitHub event file is oversized');
  const event = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(bytes.subarray(0, used)));
  return verifyCoordinationTask({ env, event, token:env.GITHUB_TOKEN, fetcher });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await readCoordinationEvent();
    console.log(JSON.stringify(result));
    if (result.status === 'SOURCE_UNVERIFIED') process.exitCode = 1;
  }
  catch {
    console.error('Coordination source read-back failed; no acknowledgement or execution authorized.');
    process.exitCode = 1;
  }
}
