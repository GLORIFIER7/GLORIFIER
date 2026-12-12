// Loopback-only A2A harness for diagnostic TCK runs. Not a deployment.
// Serves the same staging ingress, Durable Object handler and Agent Card as
// the isolated staging Worker, backed by in-memory SQLite. The harness holds
// a random per-process bearer credential and adds it only to requests that
// carry no Authorization header, so negative authentication tests still reach
// the real checks. It binds to 127.0.0.1 and never calls another host.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createA2AJsonRpcHandler, isCompatibleA2AProtocolVersion } from '../src/lib/a2a-v1.ts';
import { makeIngress, makeObjectHandler, STAGING_ORIGIN } from '../src/staging/a2a-staging-core.mjs';
import { stagingCard } from '../src/staging/a2a-staging-card.mjs';

const RPC = '/api/a2a/v1';
const MAX_BODY = 1024 * 1024;
const RENDER = 'glorifier.staging.render-artifact';
const RESPOND = 'glorifier.staging.respond-message';

// Opt-in TCK scenario profile (A2A_LOCAL_TCK_PROFILE=scenarios). The pinned
// TCK defines SUT behavior by messageId prefix (scenarios/core_operations.feature).
// This profile maps those prefixes onto GLORIFIER's explicit staging
// operations, so the real render and direct-reply code answers them. It exists
// only in this loopback harness; the staging and production Workers never
// infer behavior from message identifiers.
const SCENARIOS = [
  ['tck-artifact-file-url-', { operation: RENDER, format: 'file-url', value: 'TCK file content', filename: 'output.txt', mediaType: 'text/plain' }],
  ['tck-artifact-file-', { operation: RENDER, format: 'raw', value: 'TCK file content', filename: 'output.txt', mediaType: 'text/plain' }],
  ['tck-artifact-text-', { operation: RENDER, format: 'text', value: 'Generated text content' }],
  ['tck-artifact-data-', { operation: RENDER, format: 'data', value: { key: 'value', count: 42 } }],
  ['tck-message-response-', { operation: RESPOND, value: 'Direct message response' }],
];

export function applyScenarioProfile(payload) {
  const message = payload?.method === 'SendMessage' ? payload.params?.message : undefined;
  if (!message || typeof message.messageId !== 'string') return payload;
  const match = SCENARIOS.find(([prefix]) => message.messageId.startsWith(prefix));
  if (!match) return payload;
  return { ...payload, params: { ...payload.params, message: { ...message, parts: [{ data: match[1] }] } } };
}

const GENERATED_URL = new RegExp('^' + STAGING_ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|/\\.well-known/|/api/a2a/v1($|/artifacts/))');
export function localizeUrls(value, localOrigin, key) {
  if (typeof value === 'string') return ['url', 'jku'].includes(key) && GENERATED_URL.test(value) ? localOrigin + value.slice(STAGING_ORIGIN.length) : value;
  if (Array.isArray(value)) return value.map(item => localizeUrls(item, localOrigin));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, localizeUrls(v, localOrigin, k)]));
  return value;
}

export function createLocalA2AHarness({ port = 8790, profile = 'plain' } = {}) {
  if (!['plain', 'scenarios'].includes(profile)) throw new Error(`Unknown harness profile: ${profile}`);
  // Port 0 picks a free port; the origin is known once the server listens.
  let localOrigin = `http://127.0.0.1:${port}`;
  const db = new DatabaseSync(':memory:');
  const storage = {
    sql: { exec(query, ...args) { return { toArray: () => db.prepare(query).all(...args) }; } },
    transactionSync(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  const token = randomBytes(32).toString('base64url');
  const env = { STAGING_ORIGIN, STAGING_BEARER_TOKEN: token };
  const handle = makeObjectHandler(storage, env, isCompatibleA2AProtocolVersion, createA2AJsonRpcHandler);
  const ingress = makeIngress(stagingCard, isCompatibleA2AProtocolVersion);
  const binding = { idFromName: name => name, get: () => ({ fetch: handle }) };

  const server = createServer(async (req, res) => {
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) { res.writeHead(413).end(); return; } chunks.push(chunk); }
      const url = new URL(req.url, STAGING_ORIGIN);
      // The TCK JSON-RPC client posts to the advertised endpoint plus "/".
      if (req.method === 'POST' && url.pathname === RPC + '/' && !url.search) url.pathname = RPC;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (key !== 'host' && key !== 'content-length' && value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
      if (!headers.has('authorization')) headers.set('authorization', 'Bearer ' + token);
      let body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
      if (body && profile === 'scenarios' && url.pathname === RPC) {
        try { body = Buffer.from(JSON.stringify(applyScenarioProfile(JSON.parse(body.toString('utf8'))))); } catch { /* malformed bodies reach the real checks unchanged */ }
      }
      const response = await ingress(new Request(url, { method: req.method, headers, body }), { ...env, A2A_STAGING_TASKS: binding });
      let payload = Buffer.from(await response.arrayBuffer());
      const type = response.headers.get('content-type') || '';
      // Rewrite only the staging URLs the handler generates: the card's endpoints and
      // artifact download links. Task and message text is returned unchanged.
      if (/json/.test(type) && payload.length > 0) payload = Buffer.from(JSON.stringify(localizeUrls(JSON.parse(payload.toString('utf8')), localOrigin)));
      const out = {};
      response.headers.forEach((value, key) => { if (key !== 'content-length') out[key] = value; });
      res.writeHead(response.status, { ...out, 'content-length': String(payload.length) });
      res.end(req.method === 'HEAD' ? undefined : payload);
    } catch {
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"harness failure"}');
    }
  });
  return {
    get origin() { return localOrigin; },
    listen: () => new Promise(resolve => server.listen(port, '127.0.0.1', () => {
      localOrigin = `http://127.0.0.1:${server.address().port}`;
      resolve();
    })),
    close: () => new Promise(resolve => server.close(() => { db.close(); resolve(); })),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.A2A_LOCAL_TCK_PORT || 8790);
  const profile = process.env.A2A_LOCAL_TCK_PROFILE || 'plain';
  const harness = createLocalA2AHarness({ port, profile });
  await harness.listen();
  console.log(`Local A2A TCK harness (${profile} profile) listening on ${harness.origin}; diagnostic only`);
}
