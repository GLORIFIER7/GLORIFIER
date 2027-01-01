// Host orchestration for the existing GEAS discovery page contract.
// A caller supplies an explicit, private local evidence directory and the
// trusted last receipt digest. Reuse Digital Me's atomic content-addressed
// archive; this is not admission, a second ledger, or a scheduler.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { discoverOrganizationPage, findRegisteredOwner } from './geas-upstream-discovery.mjs';
import { readAssuranceEvidence, storeAssuranceEvidence } from '../digital-me/src/assurance-archive.mjs';

const LIMIT = 8 * 1024 * 1024; // page + optional review object
const MAX_PAGES = 100;
const SCHEMA = 'glorifier.geas.upstream-checkpoint.v1';
const HEX = /^[a-f0-9]{64}$/u;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/u;
const SPDX = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/u;
const backing = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),'buffer').get;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const registrySha256 = digest(readFileSync(new URL('../docs/architecture/geas-upstream-ecosystem-sources.json', import.meta.url)));
const refuse = () => { throw new Error('UPSTREAM_CHECKPOINT_REFUSED'); };
const int = (value, min) => Number.isSafeInteger(value) && value >= min;
const keys = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function trustedBufferView(bytes) {
  return !types.isProxy(bytes) && Buffer.isBuffer(bytes) && Object.getPrototypeOf(bytes) === Buffer.prototype &&
    !['length','byteLength','byteOffset','buffer'].some(key => Object.hasOwn(bytes,key)) &&
    !types.isSharedArrayBuffer(backing.call(bytes));
}

function decode(bytes) {
  try {
    if (!trustedBufferView(bytes) || bytes.length < 1 || bytes.length > LIMIT) refuse();
    return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
  } catch { refuse(); }
}

function scope(owner) {
  // Checkpoints store only the adapter's canonical registry spelling, not caller aliases.
  const registered = findRegisteredOwner(owner);
  if (!registered || registered.owner !== owner || registered.source !== 'github_org' ||
      registered.allow_read_only_discovery !== true) refuse();
  return registered.owner;
}

function records(rows, organization, projected = false) {
  if (!Array.isArray(rows) || rows.length > 100) refuse();
  const ids = new Set(), names = new Set();
  return rows.map(row => {
    if (!row || typeof row !== 'object' || !int(row.id, 1) ||
        typeof row.repository !== 'string' || !NAME.test(row.repository) ||
        ['.', '..'].includes(row.repository.split('/')[1]) ||
        typeof row.reported_spdx !== 'string' || !SPDX.test(row.reported_spdx) && row.reported_spdx !== 'NOT_VERIFIED') refuse();
    const lower = row.repository.toLowerCase();
    if (ids.has(row.id) || names.has(lower)) refuse();
    ids.add(row.id); names.add(lower);
    if (!projected && (row.url !== 'https://github.com/' + row.repository ||
        row.license_review !== 'NOT_VERIFIED' || row.source_copied !== false)) refuse();
    if (organization !== null && (row.repository.split('/')[0].toLowerCase() !== organization.toLowerCase() ||
        typeof row.archived !== 'boolean' || typeof row.fork !== 'boolean')) refuse();
    return {id:row.id, repository:row.repository, reported_spdx:row.reported_spdx,
      archived:organization === null ? null : row.archived, fork:organization === null ? null : row.fork};
  });
}

function checkCursor(organization, ownerId, responseSha256, cursor, next, pageSize, rows) {
  if (typeof responseSha256 !== 'string' || !HEX.test(responseSha256)) refuse();
  if (organization !== null) {
    scope(organization);
    if (!int(pageSize, 1) || pageSize > 100 || rows.length > pageSize) refuse();
    if (ownerId !== null && (!int(ownerId,1) || !rows.length)) refuse();
    if (!int(cursor, 1) || cursor > MAX_PAGES || (next === null && rows.length === pageSize) ||
        (next !== null && (next !== cursor + 1 || cursor === MAX_PAGES || !rows.length))) refuse();
  } else {
    if (pageSize !== 100 || ownerId !== null || !int(cursor, 0)) refuse();
    let last = cursor;
    for (const row of rows) {
      if (row.id <= last) refuse();
      last = row.id;
    }
    if (rows.length ? next !== last : next !== null) refuse();
  }
}

function extract(page) {
  if (!page || page.complete !== false || page.adoption_approved !== false) refuse();
  let organization, ownerId, cursor, next, pageSize;
  if (page.schema === 'glorifier.geas.organization-page.v1') {
    organization = scope(page.organization); ownerId = page.owner_id; cursor = page.page; next = page.next_page; pageSize = page.per_page;
  } else if (page.schema === 'glorifier.geas.public-directory-page.v1' && page.owners_registered === false) {
    organization = null; ownerId = null; cursor = page.since; next = page.next_since; pageSize = 100;
  } else refuse();
  const rows = records(page.repositories, organization);
  const responseSha256 = page.response_sha256;
  checkCursor(organization, ownerId, responseSha256, cursor, next, pageSize, rows);
  return {organization,ownerId,responseSha256,cursor,next,pageSize,rows};
}

function load(directory, head) {
  if (head !== null && (typeof head !== 'string' || !HEX.test(head))) refuse();
  const chain = [];
  for (let at = head; at !== null;) {
    if (chain.length >= MAX_PAGES) refuse();
    const bytes = readAssuranceEvidence(directory, at);
    const entry = decode(bytes);
    if (!keys(entry, ['schema','registrySha256','prior','organization','ownerId','responseSha256','cursor','next','pageSize','rows']) ||
        entry.schema !== SCHEMA || entry.registrySha256 !== registrySha256 ||
        (entry.prior !== null && (typeof entry.prior !== 'string' || !HEX.test(entry.prior)))) refuse();
    const projected = records(entry.rows, entry.organization, true);
    if (JSON.stringify(projected) !== JSON.stringify(entry.rows)) refuse();
    checkCursor(entry.organization,entry.ownerId,entry.responseSha256,entry.cursor,entry.next,entry.pageSize,projected);
    if (JSON.stringify(entry) !== bytes.toString('utf8')) refuse();
    chain.push(entry); at = entry.prior;
  }
  return chain.reverse();
}

function validateChain(chain) {
  if (!chain.length || chain.length > MAX_PAGES) refuse();
  const first = chain[0];
  if (first.organization !== null && first.cursor !== 1) refuse();
  const byId = new Map(), byName = new Map();
  let duplicates = 0, ownerId = null, observedOwner = false;
  for (const [i, entry] of chain.entries()) {
    if (entry.organization !== first.organization || entry.pageSize !== first.pageSize ||
        (i && (chain[i-1].next === null || chain[i-1].next !== entry.cursor))) refuse();
    if (entry.organization !== null && entry.rows.length && observedOwner && entry.ownerId !== ownerId) refuse();
    if (entry.rows.length) { ownerId = entry.ownerId; observedOwner = true; }
    const sizeBefore = byId.size;
    for (const row of entry.rows) {
      const key = row.repository.toLowerCase(), prior = byId.get(row.id);
      if (byName.has(key) && byName.get(key) !== row.id) refuse();
      if (prior && JSON.stringify(prior) !== JSON.stringify(row)) refuse();
      if (prior) duplicates++;
      byId.set(row.id,row); byName.set(key,row.id);
    }
    if (entry.rows.length && byId.size === sizeBefore) refuse();
  }
  return {organization:first.organization, ownerId, startCursor:first.cursor, pageSize:first.pageSize, pages:chain.length,
    nextCursor:chain.at(-1).next, uniqueRepositories:byId.size, duplicateObservations:duplicates,
    scopeExhausted:chain.at(-1).next === null, evidence:'NOT VERIFIED',
    complete:false, adoptionApproved:false, acquisitionAuthorized:false,
    memoryAdmissionAuthorized:false, executionAuthorized:false, publicationAuthorized:false};
}

// Preserve previous receipt on any invalid page, missing/corrupt chain or
// archive failure. No rolling pointer is writable here: caller retains the
// returned digest outside the cache. Same page/prior yields the same digest.
export function appendUpstreamCheckpoint(directory, previousSha256, pageBytes) {
  const chain = load(directory, previousSha256);
  const page = extract(decode(pageBytes));
  const entry = {schema:SCHEMA, registrySha256, prior:previousSha256, ...page};
  const result = validateChain([...chain,entry]);
  const headSha256 = storeAssuranceEvidence(directory,Buffer.from(JSON.stringify(entry)));
  return {headSha256,...result};
}

export function resumeUpstreamCheckpoint(directory, headSha256) {
  const chain = load(directory,headSha256);
  return {headSha256,...validateChain(chain)};
}

// Advance exactly once. Never derive the cursor from an untrusted link, skip
// ahead on failure, or reuse an exhausted chain as the start of a new scan.
export async function refreshOrganizationCheckpoint(directory, head, owner, {fetchImpl, perPage} = {}) {
  const organization = scope(owner);
  const previous = head === null ? null : resumeUpstreamCheckpoint(directory, head);
  if (previous && (previous.organization !== organization || previous.scopeExhausted ||
      previous.ownerId === null || (perPage !== undefined && perPage !== previous.pageSize))) refuse();
  const page = await discoverOrganizationPage(organization, previous?.nextCursor ?? 1, {
    perPage: previous?.pageSize ?? perPage ?? 100, knownOwnerId: previous?.ownerId ?? null, fetchImpl,
  });
  if (page.repositories.length && page.owner_id === null) refuse();
  return appendUpstreamCheckpoint(directory, head, Buffer.from(JSON.stringify(page)));
}

// Require an ID-bearing organization, even for a terminal snapshot. An empty
// response alone cannot establish continuity of ownership or mass removal.
export function readOrganizationSnapshot(directory, headSha256) {
  const chain = load(directory, headSha256);
  const summary = validateChain(chain);
  if (!summary.scopeExhausted || summary.organization === null || summary.ownerId === null) refuse();
  const byId = new Map();
  for (const entry of chain) for (const row of entry.rows) byId.set(row.id, row);
  return {headSha256, ...summary, rows: [...byId.values()].sort((a,b) => a.id - b.id)};
}

export function compareOrganizationCheckpoints(directory, priorHeadSha256, headSha256) {
  const prior = readOrganizationSnapshot(directory, priorHeadSha256);
  const {rows, ...summary} = readOrganizationSnapshot(directory, headSha256);
  if (prior.ownerId !== summary.ownerId || prior.organization !== summary.organization) refuse();
  const names = new Map(prior.rows.map(row => [row.repository.toLowerCase(), row.id]));
  const before = new Map(prior.rows.map(row => [row.id, row]));
  const changes = [];
  let unchanged = 0;
  for (const current of rows) {
    const {id, repository} = current;
    const previous = before.get(id);
    const priorId = names.get(repository.toLowerCase());
    if ((priorId !== undefined && priorId !== id) || (previous && previous.repository !== repository)) refuse();
    before.delete(id);
    if (previous && JSON.stringify(previous) === JSON.stringify(current)) unchanged++;
    else changes.push({id, change: previous ? 'changed' : 'added', prior: previous ?? null, current});
  }
  for (const [id, row] of before) changes.push({id, change:'not_observed', prior:row, current:null});
  return {schema:'glorifier.geas.organization-delta.v1', priorHeadSha256, ...summary,
    unchanged, changes: changes.sort((a,b) => a.id - b.id)};
}

export async function readCheckpointInput(stream) {
  let length=0; const chunks=[];
  for await (const chunk of stream) {
    if (typeof chunk !== 'string' && !trustedBufferView(chunk)) refuse();
    const size = Buffer.byteLength(chunk);
    if (size > LIMIT - length) refuse();
    const bytes = Buffer.from(chunk);
    if (bytes.length !== size) refuse();
    length += bytes.length;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, length);
}

async function main() {
  const [mode, directory, head, ...rest] = process.argv.slice(2);
  if (directory && head && rest.length === 1) {
    if (mode === 'diff') return compareOrganizationCheckpoints(directory, head, rest[0]);
    if (mode === 'refresh') return refreshOrganizationCheckpoint(directory, head === '-' ? null : head, rest[0]);
  }
  if (rest.length || !directory || !head || !['append','resume'].includes(mode)) refuse();
  if (mode === 'resume') return resumeUpstreamCheckpoint(directory,head);
  return appendUpstreamCheckpoint(directory,head === '-' ? null : head,await readCheckpointInput(process.stdin));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(()=>{
    process.stderr.write('GEAS upstream checkpoint refused\n'); process.exitCode=1;
  });
}
