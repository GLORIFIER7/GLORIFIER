import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { LIMITS, prepareInternetKnowledgeCandidate } from './knowledge-compute.mjs';

const DOMAINS = new Set(['technology', 'research', 'standards', 'economics', 'health',
  'education', 'agriculture', 'general-knowledge', 'public-data', 'business', 'law-policy', 'environment']);
const MAX_CATALOG_BYTES = 128 * 1024;
const MAX_SOURCES = 256;
export const WORLD_KNOWLEDGE_BATCH_LIMITS = Object.freeze({maxObservations: 32, maxTotalSourceBytes: 2 * 1024 * 1024});
const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const INPUT_KEYS = ['sourceId', 'sourceUrl', 'observedAt', 'sourceBytes', 'note'];
const fail = reason => { throw new Error(reason); };

function exactDataRecord(value, keys) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length &&
    keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value'));
}

// Scope checking is solely a metadata binding. It is deliberately NOT a
// network fetcher, SSRF check, proof of ownership, or permission to collect.
function canonicalScopeUrl(raw) {
  if (typeof raw !== 'string' || raw.length > LIMITS.maxSourceUrlBytes ||
      Buffer.byteLength(raw) > LIMITS.maxSourceUrlBytes || /[\u0000-\u0020\u007f\\%?#]/u.test(raw)) fail('invalid reference URL');
  let url;
  try { url = new URL(raw); } catch { fail('invalid reference URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || raw !== url.href ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/u.test(url.hostname) ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|onion)$/u.test(url.hostname)) fail('invalid reference URL');
  return url;
}

function scopeMatches(url, scope) {
  return url.origin === scope.origin && (scope.pathname === '/' ||
    url.pathname === scope.pathname.slice(0, -1) || url.pathname.startsWith(scope.pathname));
}

function loadCatalog() {
  const bytes = readFileSync(new URL('../../docs/architecture/world-knowledge-sources.json', import.meta.url));
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_CATALOG_BYTES) fail('invalid source catalog size');
  const catalog = JSON.parse(bytes.toString('utf8'));
  if (!exactDataRecord(catalog, ['schema', 'version', 'referenceCheckedOn', 'notice', 'sources']) ||
      catalog.schema !== 'glorifier.world-knowledge-source-catalog.v1' ||
      typeof catalog.referenceCheckedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(catalog.referenceCheckedOn) ||
      typeof catalog.version !== 'string' || !/^\d{4}-\d{2}-\d{2}\.[1-9]\d{0,5}$/u.test(catalog.version) ||
      !catalog.version.startsWith(catalog.referenceCheckedOn + '.') ||
      typeof catalog.notice !== 'string' || !catalog.notice.trim() || catalog.notice.length > 1024 ||
      !Array.isArray(catalog.sources) || catalog.sources.length < 1 || catalog.sources.length > MAX_SOURCES) fail('invalid source catalog');
  const date = new Date(catalog.referenceCheckedOn + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== catalog.referenceCheckedOn) fail('invalid catalog date');
  const ids = new Set();
  const scopes = new Set();
  const sources = catalog.sources.map(source => {
    if (!exactDataRecord(source, ['id', 'organization', 'name', 'entryPoint', 'scope', 'domains']) ||
        typeof source.id !== 'string' || !SOURCE_ID.test(source.id) || ids.has(source.id) ||
        typeof source.name !== 'string' || !source.name.trim() || source.name.length > 160 ||
        typeof source.organization !== 'string' || !source.organization.trim() || source.organization.length > 160 ||
        !Array.isArray(source.domains) || source.domains.length < 1 ||
        source.domains.length > DOMAINS.size || new Set(source.domains).size !== source.domains.length ||
        !source.domains.every(domain => DOMAINS.has(domain))) fail('invalid source registration');
    const scope = canonicalScopeUrl(source.scope);
    const entry = canonicalScopeUrl(source.entryPoint);
    if (!scope.pathname.endsWith('/') || scopes.has(scope.href) || !scopeMatches(entry, scope)) fail('invalid source scope');
    ids.add(source.id);
    scopes.add(scope.href);
    return Object.freeze({ ...source, domains: Object.freeze([...source.domains]), disposition: 'REFERENCE_ONLY' });
  });
  return { version: catalog.version, sha256: createHash('sha256').update(bytes).digest('hex'), sources: Object.freeze(sources) };
}

const CATALOG = loadCatalog();
const SOURCES_BY_ID = new Map(CATALOG.sources.map(source => [source.id, source]));
export const WORLD_KNOWLEDGE_CATALOG_VERSION = CATALOG.version;

/** List curated reference-only sources. A domain filter is not a live search. */
export function listWorldKnowledgeSources(domain) {
  if (domain === undefined) return CATALOG.sources;
  if (typeof domain !== 'string' || !DOMAINS.has(domain)) fail('unknown knowledge domain');
  return Object.freeze(CATALOG.sources.filter(source => source.domains.includes(domain)));
}

function sourceByteLength(input) {
  if (!exactDataRecord(input, INPUT_KEYS) || typeof input.sourceId !== 'string') fail('invalid registered source observation');
  const bytes = input.sourceBytes;
  if (types.isProxy(bytes) || !Buffer.isBuffer(bytes) || Object.getPrototypeOf(bytes) !== Buffer.prototype ||
      Object.hasOwn(bytes, 'byteLength') || bytes.byteLength < 1 || bytes.byteLength > LIMITS.maxSourceBytes) fail('invalid source bytes');
  return bytes.byteLength;
}

/**
 * Bind already acquired bytes and an original note to a registered reference,
 * then reuse the native bounded memory-candidate contract. The trusted caller
 * still owns all acquisition, access, licensing, privacy and claim checks.
 * No source bytes are fetched or retained and no authority is conferred.
 */
export function prepareRegisteredKnowledgeCandidate(input) {
  sourceByteLength(input);
  const source = SOURCES_BY_ID.get(input.sourceId);
  if (!source) fail('unregistered knowledge source');
  const observedUrl = canonicalScopeUrl(input.sourceUrl);
  if (!scopeMatches(observedUrl, canonicalScopeUrl(source.scope))) fail('source reference outside registered scope');
  const candidate = prepareInternetKnowledgeCandidate(input);
  return {
    ...candidate,
    catalogReference: Object.freeze({
      catalogVersion: WORLD_KNOWLEDGE_CATALOG_VERSION,
      catalogSha256: CATALOG.sha256,
      sourceId: source.id,
      organization: source.organization,
      scope: source.scope,
      scopeMatched: true,
      disposition: source.disposition,
      acquisitionAuthorized: false,
    }),
  };
}

/** Bounded offline aggregation; no partial result and no automatic writes. */
export function prepareRegisteredKnowledgeBatch(observations) {
  if (types.isProxy(observations) || !Array.isArray(observations) || Object.getPrototypeOf(observations) !== Array.prototype ||
      observations.length < 1 || observations.length > WORLD_KNOWLEDGE_BATCH_LIMITS.maxObservations ||
      Reflect.ownKeys(observations).length !== observations.length + 1) fail('invalid observation batch');
  let totalSourceBytes = 0;
  const items = [];
  for (let index = 0; index < observations.length; index++) {
    const item = Object.getOwnPropertyDescriptor(observations, index);
    if (!item || !Object.hasOwn(item, 'value')) fail('invalid batch observation');
    totalSourceBytes += sourceByteLength(item.value);
    if (totalSourceBytes > WORLD_KNOWLEDGE_BATCH_LIMITS.maxTotalSourceBytes) fail('aggregate source byte limit');
    items.push(item.value);
  }
  const groups = new Map();
  for (const item of items) {
    const candidate = prepareRegisteredKnowledgeCandidate(item);
    const key = candidate.memoryCandidate.memoryKey;
    const prior = groups.get(key);
    if (prior) prior.observationTimes.push(candidate.observedAt);
    else groups.set(key, {candidate, observationTimes: [candidate.observedAt]});
  }
  return {
    candidates: [...groups.values()], inputCount: items.length, distinctCount: groups.size,
    duplicateCount: items.length - groups.size, totalSourceBytes, evidence: 'NOT VERIFIED',
    acquisitionAuthorized: false, persistenceAuthorized: false, publicationAuthorized: false, executionAuthorized: false,
  };
}
