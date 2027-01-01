import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { apiError, unexpectedError } from '../api-failure';
import { executeComputeTask } from '../compute/orchestrator';
import { PaymentRefusedError } from '../payments/paypal';
import { matchesSecret } from './backend-auth';
import { isA2AMachineRpcPath, isProtectedApiReadPath, shouldBypassApiAuthentication } from './protected-api-paths';
import { publicStatusView } from './public-status-view';
import { getAutonomousAuthenticationVerificationSnapshot, getPublicAutonomousAuthenticationVerificationSnapshot } from '../autonomous-auth-verification';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const protectedPaths = [
  '/api/economy/glr/intents',
  '/API/ECONOMY/GLR/INTENTS',
  '/api/Economy/glr/intents/intent-123',
  '/API/economy/GLR/INTENTS/intent-123',
  '/api/economy/glr/intents/intent-123/',
  '/api/payouts',
  '/api/agents/tasks',
  '/API/AGENTS/TASKS/task-123',
  '/api/a2a/tasks',
  '/api/federated-a2a/v3/tasks',
  '/api/a2a/tasks',
  '/API/A2A/TASKS/task-123',
  '/API/AUTH/SESSION',
  '/api/linux/runtimes',
  '/api/linux/runtimes/linux-123e4567-e89b-42d3-a456-426614174000/tasks',
  '/api/mobile/device/me',
];

const unprotectedPaths = [
  '/economy/glr/intents-export',
  '/economy/glr/intent',
  '/economy/glr/intentss/intent-123',
  '/economy/glr',
  '/a2a/task',
  '/a2a/tasks-export',
  '/federated-a2a/v3/tasks-export',
  '/public/status',
];

const authenticationBypassCases: Array<[string, string, boolean]> = [
  ['OPTIONS', '/public/status', true],
  ['GET', '/public/status', true],
  ['HEAD', '/public/status', true],
  ['GET', '/economy/glr/intents/intent-123', false],
  ['GET', '/linux/runtimes', false],
  ['GET', '/linux/runtimes/linux-123e4567-e89b-42d3-a456-426614174000/tasks', false],
  ['HEAD', '/A2A/TASKS/task-123', false],
  ['POST', '/public/status', false],
  ['POST', '/ai/broker-chat', false],
  ['POST', '/api/ai/broker-chat', false],
  ['PUT', '/public/status', false],
  ['DELETE', '/public/status', false],
  ['POST', '/linux/agent/linux-123e4567-e89b-42d3-a456-426614174000/heartbeat', true],
  ['POST', '/api/linux/agent/linux-123e4567-e89b-42d3-a456-426614174000/heartbeat', true],
  ['POST', '/linux/agent/linux-123e4567-e89b-42d3-a456-426614174000/tasks/claim', true],
  ['POST', '/linux/agent/linux-123e4567-e89b-42d3-a456-426614174000/tasks/linux-task-123e4567-e89b-42d3-a456-426614174000/result', true],
  ['post', '/linux/agent/linux-123e4567-e89b-42d3-a456-426614174000/heartbeat', true],
  ['GET', '/linux/agent/linux-123e4567-e89b-42d3-a456-426614174000/heartbeat', false],
  ['POST', '/linux/agent/not-a-runtime/heartbeat', false],
  ['POST', '/linux/agent/linux-123e4567-e89b-42d3-a456-426614174000/tasks/linux-task-bad/result', false],
  ['POST', '/linux/agent/linux-123e4567-e89b-42d3-a456-426614174000/tasks/claim/extra', false],
  ['POST', '/linux/runtimes/enroll', false],
  ['POST', '/webhooks/paypal', true],
  ['POST', '/api/webhooks/paypal', true],
  ['POST', '/webhooks/paypal/other', false],
  ['POST', '/webhooks', false],
  ['DELETE', '/webhooks/paypal', false],
  ['POST', '/brand-monitor/scan', true],
  ['POST', '/api/brand-monitor/scan', true],
  ['POST', '/brand-monitor/scan/other', false],
  ['POST', '/brand-monitor/terms', false],
];

const server = readFileSync('server.ts', 'utf8');

/** Every GET route in server.ts that answers without any identity, each with only its own source. */
const routeRegistrations = server.match(/^app\.\w+\((?:.*\);$|[\s\S]*?^\}\);?$)/gm) ?? [];
/** Middleware named before the first handler applies to every request of the route. */
const guards = (source: string): string => source.slice(0, source.indexOf('=>'));
const ownerGuard = /\brequireOwner(?:OrInternalService)?\b/;
const anonymousReads = routeRegistrations.filter((source) => {
  const path = /^app\.get\('\/api([^']*)'/.exec(source)?.[1];
  if (path === undefined || !shouldBypassApiAuthentication('GET', path)) return false;
  return !/\brequire(?:Authentication|Owner|OwnerOrInternalService)\b/.test(guards(source));
});
const anonymousRead = (path: string): string => {
  const source = anonymousReads.find((candidate) => candidate.startsWith(`app.get('${path}'`));
  assert.ok(source, `${path} must stay readable without an identity`);
  return source;
};
const readRoute = (path: string): string => {
  const source = routeRegistrations.find((candidate) => candidate.startsWith(`app.get('${path}'`));
  assert.ok(source, `${path} must exist`);
  return source;
};

/** Runs helpers of server.ts on their own, as in production, with stand-ins for what they call. */
const serverHelpers = (names: string[], standIns: Record<string, unknown> = {}) => {
  const sources = names.map((name) => {
    const source = new RegExp(`^(?:const|function) ${name}\\b(?:.*;$|[\\s\\S]*?^\\};?$)`, 'm').exec(server)?.[0];
    assert.ok(source, `server.ts must contain ${name}`);
    return stripTypeScriptTypes(source);
  });
  return runInNewContext(`${sources.join('\n')}\n({ ${names.join(', ')} })`, {
    console, process: { env: { NODE_ENV: 'production' } }, ...standIns,
  });
};

/**
 * Writes that need no owner. They act on the caller's own records, answer the caller, or always
 * refuse. A Linux agent and the scheduled brand scan prove their own credential, and PayPal the
 * signature of its message. Every other write belongs to the owner.
 */
const writesForSignedInCallers = [
  '/a2a/handoffs/verify',
  '/a2a/tasks',
  '/agents/tasks',
  '/ai/audit-footprint',
  '/ai/broker-chat',
  '/ai/collaborate',
  '/ai/collaborate-gpt-fix',
  '/ai/compliance-scientist',
  '/ai/evaluate-offer',
  '/ai/finance-scientists',
  '/ai/generate-clawback',
  '/ai/patent-attorney-scientist',
  '/ai/role',
  '/ai/specialist-council',
  '/ai/work-247-gpt/toggle',
  '/ai/work-247-gpt/trigger',
  '/ai/work-together-gpt',
  '/app-state',
  '/brand-monitor/scan',
  '/broker/alpaca/revoke',
  '/broker/alpaca/verify',
  '/compute/task',
  '/economy/glr/intents',
  '/federated-a2a/v3/tasks',
  '/glr-commerce/ai-summary',
  '/governance/geas/reconciliation/authority/attenuate',
  '/governance/geas/reconciliation/authority/evaluate',
  '/governance/geas/reconciliation/validate',
  '/linux/agent/:runtimeId/heartbeat',
  '/linux/agent/:runtimeId/tasks/:taskId/result',
  '/linux/agent/:runtimeId/tasks/claim',
  '/mobile/device/me',
  '/mobile/device/register',
  '/mobile/device/telemetry',
  '/monetization/capture',
  '/monetization/checkout',
  '/scientists/approve',
  '/scientists/loop/toggle',
  '/scientists/monetization/claim',
  '/scientists/resolve',
  '/scientists/submit',
  '/webhooks/paypal',
];

test('global agent policies and authorization decisions require owner or service access', () => {
  for (const path of ['/api/agents/control-plane', '/api/agents/control-plane/:agentId']) {
    assert.match(guards(readRoute(path)), /\brequireOwnerOrInternalService\b/);
  }
  const check = routeRegistrations.find(source =>
    source.startsWith("app.post('/api/agents/control-plane/:agentId/authorize'"));
  assert.ok(check);
  assert.match(guards(check), /\brequireOwnerOrInternalService\b/);
  assert.match(check, /authorizeAgentRequest\(String\(req.params.agentId\), req.body, isOwner\(/);
  assert.doesNotMatch(check, /Boolean\(req.body/);
});

void test('only the owner or the internal service may change shared records', () => {
  const writes = routeRegistrations.filter((source) => /^app\.(?:post|put|patch|delete)\(/.test(source));
  assert.equal(writes.length, server.match(/^app\.(?:post|put|patch|delete)\(/gm)?.length, 'the scan must find every write');
  const withoutOwner = writes
    .filter((source) => !ownerGuard.test(guards(source)))
    .map((source) => /'\/api([^']*)'/.exec(source)?.[1]);
  assert.deepEqual(
    withoutOwner.sort(),
    writesForSignedInCallers,
    'guard a write to shared records with requireOwnerOrInternalService, or list it above',
  );
});

void test('the brand scan needs the owner unless the caller has the scan secret, and no secret set means no exception', () => {
  const ask = (configured?: string, supplied?: string) => serverHelpers(['requireBrandScanOrOwner'], {
    matchesSecret,
    process: { env: { BRAND_MONITOR_WEBHOOK_SECRET: configured } },
    requireOwnerOrInternalService: () => 'owner only',
  }).requireBrandScanOrOwner({ get: () => supplied }, {}, () => 'accepted');
  assert.equal(ask('fixture', 'fixture'), 'accepted');
  for (const [configured, supplied] of [['fixture', 'fixturE'], ['fixture', 'fixture2'], ['fixture'], [], [undefined, 'undefined'], ['', ''], [' ', ' ']]) {
    assert.equal(ask(configured, supplied), 'owner only', `${configured} ${supplied}`);
  }
  const route = routeRegistrations.find((source) => source.startsWith("app.post('/api/brand-monitor/scan'"));
  assert.match(guards(String(route)), /, requireBrandScanOrOwner, /);
});

/** A name is enough: a model function handed to a helper can start inference as well as a direct call. */
// runAgentTask and runOwnerApprovedA2ATask are shared runs of an accepted task; their callers reserve or hold the owner's word.
const startsInference = /\b(?:runAgentTask|runOwnerApprovedA2ATask|runModelExecution|runIntelligenceModel|refreshIntelligenceReport|executeThroughProviderRegistry|executeComputeTask|runSpecialistCouncil|aiOrchestrator\.(?:generate|collaborate|resilientGenerate|consensus))\b/;

void test('only customer dispatches reserve quota, exactly once before inference', () => {
  assert.doesNotMatch(server, /^app\.use\(.*(?:countAiRequest|reserveAiRequest)/m, 'prefixes include controls and unknown routes');
  const authentication = server.indexOf('return requireAuthentication(req, res, next);');
  assert.ok(authentication > 0);
  const exempt: string[] = [];
  for (const source of routeRegistrations) {
    if (!/^app\.(?:post|put|patch|delete)\(/.test(source) || ownerGuard.test(guards(source))) {
      assert.doesNotMatch(source, /reserveAiRequest/);
      continue;
    }
    const path = String(/'([^']*)'/.exec(source)?.[1]);
    const dispatch = source.search(startsInference);
    if (dispatch === -1) {
      assert.doesNotMatch(source, /reserveAiRequest/, path);
      continue;
    }
    if (!source.includes('reserveAiRequest')) {
      exempt.push(path);
      continue;
    }
    assert.ok(server.indexOf(source) > authentication, path);
    assert.equal(source.match(/reserveAiRequest/g)?.length, 1, path);
    assert.match(source.slice(0, dispatch), path === '/api/agents/tasks'
      ? /if \(!approvalRequired && !await reserveAiRequest\(req, res\)\) return;[\s\S]*if \(approvalRequired\)[\s\S]*return res\.status\(202\)/
      : /if \(!await reserveAiRequest\(req, res\)\) return;/, path);
    if (source.includes('runSpecialistCouncil')) {
      assert.match(source, /validateSpecialistCouncilInput\(input\);\s*if \(!await reserveAiRequest/, path);
    }
  }
  assert.deepEqual(exempt.sort(), [
    '/api/a2a/tasks', // Runs a model only with the approval of the owner.
    '/api/glr-commerce/ai-summary', // Paid for in GLR.
    '/api/scientists/resolve', // Always refuses.
  ], 'reserve quota for a new customer AI route, or document its exemption');
  // The role alias delegates to these handlers and must not charge twice.
  for (const name of ['handlePatentAttorneyScientistRequest', 'handleComplianceScientistRequest']) {
    const start = server.indexOf('async function ' + name + '(');
    assert.ok(start > authentication, name);
    const body = server.slice(start, server.indexOf('\n}', start));
    assert.equal(body.match(/reserveAiRequest/g)?.length, 1, name);
    assert.match(body, /if \(!await reserveAiRequest\(req, res\)\) return;\s*const execution = await runModelExecution/, name);
  }
});

void test('reads of asset records, one tenant and a fresh report belong to the owner', () => {
  for (const path of [
    '/api/assets/verification',
    '/api/assets/verification/internet-sweep',
    '/api/assets/verification/attestation',
  ]) {
    assert.match(guards(readRoute(path)), ownerGuard, path);
  }
  assert.match(
    readRoute('/api/work-units/summary').split('\n', 1)[0],
    /, requireOwnerForTenant, /,
    'the platform totals stay public, one tenant does not',
  );
  assert.match(
    server,
    /const requireOwnerForTenant = [^;]*req\.query\.tenantId \? requireOwnerOrInternalService\(req, res, next\) : next\(\);/,
  );
  assert.match(
    readRoute('/api/intelligence/report'),
    /\}, requireOwnerOrInternalService, async[\s\S]*refreshIntelligenceReport\(\)/,
    'a refresh replaces the shared report, like the POST',
  );
});

void test('protected API path matching is case-insensitive and exact', () => {
  for (const path of protectedPaths) {
    assert.equal(
      isProtectedApiReadPath(path.replace(/^\/api/i, '')),
      true,
      `expected protected path to match regardless of case: ${path}`,
    );
  }

  for (const path of unprotectedPaths) {
    assert.equal(isProtectedApiReadPath(path), false, `unexpected protected-path match: ${path}`);
  }
});

void test('only safe public read methods bypass API authentication', () => {
  for (const [method, pathname, expected] of authenticationBypassCases) {
    assert.equal(
      shouldBypassApiAuthentication(method, pathname),
      expected,
      `unexpected authentication bypass decision for ${method} ${pathname}`,
    );
  }
});

void test('Express API middleware enforces the tested authentication policy', () => {
  assert.match(
    server,
    /if \(shouldBypassApiAuthentication\(req\.method, req\.path \|\| ''\)\) return next\(\)/,
    'the Express API middleware must use the tested authentication bypass policy',
  );
  assert.match(
    server,
    /return requireAuthentication\(req, res, next\)/,
    'protected reads and state-changing requests must continue through the typed authentication middleware',
  );
  assert.doesNotMatch(
    server,
    /return requireAuthentication\(req as any, res, next\)/,
    'the API authentication middleware must not use an unsafe any cast',
  );
});

void test('a read that needs the caller identity is authenticated before its handler runs', () => {
  for (const source of anonymousReads) {
    assert.doesNotMatch(
      source,
      /\breq(?: as \w+\))?\.auth\b/,
      `nobody is signed in on an anonymous read, so protect this path: ${source.split('\n', 1)[0]}`,
    );
  }
});

void test('anonymous reads cannot start provider inference', () => {
  for (const source of anonymousReads) {
    const use = source.search(startsInference);
    if (use === -1) continue;
    assert.match(
      source.slice(0, use),
      /\brequire(?:Authentication(?:ForAiProbe)?|OwnerOrInternalService),/,
      `an identity check must come before inference in: ${source.split('\n', 1)[0]}`,
    );
  }
  assert.match(
    server,
    /const requireAuthenticationForAiProbe = [^;]*requestsAiProbe\(req\) \? requireOwnerOrInternalService\(req, res, next\) : next\(\);/,
    'a live AI probe requires the owner or internal service',
  );
  assert.match(
    anonymousRead('/api/runtime-verification'),
    /const probeAi = requestsAiProbe\(req\);/,
    'the route must probe on exactly the condition that required the identity',
  );
});

void test('anonymous reads never return raw exception text', () => {
  assert.ok(anonymousReads.length > 50, 'the scan must find the public reads');
  for (const source of anonymousReads) {
    assert.doesNotMatch(
      source,
      /\b(?:details|error|reason): *(?:err|error|e)\b\??(?:\.message| instanceof)/,
      `use apiError, which withholds details in production: ${source.split('\n', 1)[0]}`,
    );
  }
});

/**
 * Outside the owner's routes, only these lines use the text of a caught error. This server wrote the
 * text, or it goes to the log. Any other failure answers with a fixed text, through unexpectedError.
 */
const usesOfErrorText = [
  'if (error instanceof PaymentRefusedError) return apiError(res, 400, error.message);',
  'const errMsg = err?.message || String(err);', // Nothing calls this helper.
  'return res.status(error.statusCode).json({ ok: false, code: error.code, error: error.message, verified: false });', // A typed LlamaCloud error.
  'return res.status(400).json({ error: err.message });', // A typed refusal of the council's input.
  "return unexpectedError(res, 500, err instanceof SpecialistCouncilIncompleteError ? err.message : 'Failed to convene specialist council', err);",
  // The scientist fleet always refuses, with a fixed text.
  "res.status(503).json({ ok: false, status: 'unavailable', error: err.message || 'Independent issue verification is unavailable; no resolution was recorded.' });",
  "res.status(503).json({ ok: false, status: 'unavailable', error: err.message || 'Provider-confirmed bounty settlement is unavailable; no payout was recorded.' });",
  "res.status(503).json({ ok: false, status: 'unavailable', error: err.message || 'Scientist Fleet execution is unavailable; no target was submitted.' });",
];

void test('only the owner can read the text of an unexpected failure', () => {
  const shared = routeRegistrations
    .filter((source) => ownerGuard.test(guards(source)))
    .reduce((text, source) => text.replace(source, ''), server);
  const uses = shared.split('\n').map((line) => line.trim()).filter((line) => !/\bconsole\.\w+\(/.test(line)
    && /\b(?:err|error|e|cause)\??\.message\b|\bString\((?:err|error|e|cause)\)/.test(line));
  assert.deepEqual(uses, usesOfErrorText);
  assert.doesNotMatch(shared, /\bcallerError\(/, 'it answers with the text of an error, so only the owner may reach it');
});

void test('a mission request that the database refuses leaves its reason in the log', () => {
  const routes = routeRegistrations.filter((source) => source.includes("'/api/autopilot/missions") && source.includes('catch (error)'));
  assert.ok(routes.length >= 3, 'admission, list and lookup');
  for (const source of routes) assert.doesNotMatch(source, /\bapiError\(res, (?:.*\? 400 : )?503, [^;]*\berror\);/, `use unexpectedError in ${source.split('\n', 1)[0]}`);
});

void test('a customer reads why a payment was refused, not the text of a database, network or code failure', (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const mode = process.env.NODE_ENV;
  t.after(() => { if (mode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = mode; });
  const { paymentError } = serverHelpers(['paymentError'], { PaymentRefusedError, apiError, unexpectedError });
  const answer = (error: unknown) => {
    const sent: unknown[] = [];
    const response = { status: (code: number) => { sent.push(code); return response; }, json: (body: object) => { sent.push({ ...body }); } };
    paymentError(response, 'Unable to create checkout', error);
    return sent;
  };
  assert.deepEqual(answer(new PaymentRefusedError('Unknown plan')), [400, { ok: false, error: 'Unknown plan' }]);
  const failures = [
    new Error('Connection terminated unexpectedly'),
    Object.assign(new Error('password authentication failed for user "app"'), { name: 'error', code: '28P01' }),
    Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }),
    new TypeError('fetch failed'),
  ];
  for (const env of ['production', 'development', 'test']) {
    process.env.NODE_ENV = env;
    for (const failure of failures) assert.deepEqual(answer(failure), [503, { ok: false, error: 'Unable to create checkout' }]);
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments.at(-1)), [...failures, ...failures, ...failures], 'the log has the reason');
});

void test('only the owner and the internal service see the account behind a connection', () => {
  const { connectionView } = serverHelpers(['connectionView'], {
    isOwner: (auth: { uid: string }) => auth.uid === 'owner-uid',
    isInternalServiceRequest: (req: { internal?: boolean }) => req.internal === true,
  });
  const connection = { id: 'connection-1', provider: 'alpaca', status: 'authorized', accountRef: 'account-1', metadata: { environment: 'live' } };
  assert.deepEqual(
    JSON.parse(JSON.stringify(connectionView({ auth: { uid: 'customer-uid' } }, connection))),
    { ...connection, accountRef: null, metadata: {} },
  );
  assert.equal(connectionView({ auth: { uid: 'owner-uid' } }, connection), connection);
  assert.equal(connectionView({ internal: true }, connection), connection);

  const readers = routeRegistrations.filter((source) => !ownerGuard.test(guards(source)) && /\b(?:listConnections|getConnection)\(/.test(source));
  assert.equal(readers.length, 3, 'the list, one connection, and the agent task that names one');
  for (const source of readers) {
    assert.match(source, /\bconnections?: .*\bconnectionView\(/);
    assert.doesNotMatch(source, /[{,] connection \}/, 'the whole record must not be in the answer');
  }
});

void test('a failed compute worker is named without exposing private response text in the answer or logs', async (t) => {
  const environment = process.env;
  process.env = { OLLAMA_BASE_URL: 'http://localhost:11434', OLLAMA_AUTH_TOKEN: 'fixture', OLLAMA_AUTHORIZED: 'true', OLLAMA_MODELS: 'fixture' };
  t.after(() => { process.env = environment; });
  t.mock.method(globalThis, 'fetch', async () => new Response('no runner at 10.0.0.5:9000', { status: 500 }));
  const log = t.mock.method(console, 'warn', () => {});

  const { status, error } = await executeComputeTask({ id: 'task-1', objective: 'a task', taskType: 'inference' });
  assert.equal(status, 'failed');
  assert.match(String(error), /Self-Hosted Ollama Inference/);
  assert.doesNotMatch(String(error), /10\.0\.0\.5/);
  assert.match(String(log.mock.calls[0]?.arguments), /request failed/);
  assert.doesNotMatch(String(log.mock.calls[0]?.arguments), /10\.0\.0\.5/);
});

void test('native Ollama compute requires an authorized endpoint and a configured exact model', async (t) => {
  const environment = process.env;
  process.env = { OLLAMA_BASE_URL: 'http://localhost:11434', OLLAMA_AUTH_TOKEN: 'fixture', OLLAMA_MODELS: 'fixture:latest' };
  t.after(() => { process.env = environment; });
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({
    model: 'fixture:latest', done: true, done_reason: 'stop', response: 'answer',
  }));
  const task = { id: 'task-1', objective: 'a task', taskType: 'inference' as const };
  const unauthorized = await executeComputeTask(task);
  assert.equal(unauthorized.status, 'failed', 'token presence is not authorization');
  assert.equal(unauthorized.dispatchOutcome, 'not-dispatched');
  process.env.OLLAMA_AUTHORIZED = 'true';
  assert.equal((await executeComputeTask({ ...task, preferredModel: 'not-configured' })).status, 'failed');
  for (const endpoint of ['ftp://localhost:11434', 'http://user:secret@localhost:11434', 'http://localhost:11434/?token=secret', 'http://localhost:11434/#fragment']) {
    process.env.OLLAMA_BASE_URL = endpoint;
    assert.equal((await executeComputeTask(task)).status, 'failed', 'invalid endpoint must fail before dispatch');
  }
  assert.equal(request.mock.callCount(), 0);
});

void test('native Ollama compute rejects unproven terminal output and does not dispatch another worker', async (t) => {
  const environment = process.env;
  process.env = {
    OLLAMA_BASE_URL: 'http://localhost:11434', OLLAMA_AUTH_TOKEN: 'fixture', OLLAMA_AUTHORIZED: 'true', OLLAMA_MODELS: 'fixture',
    GLORIFIER_COMPUTE_WORKER_URL: 'https://worker.example.invalid', GLORIFIER_COMPUTE_WORKER_TOKEN: 'fixture', GLORIFIER_WORKER_MODELS: 'fixture',
  };
  t.after(() => { process.env = environment; });
  t.mock.method(console, 'warn', () => {});
  const valid = { model: 'fixture:latest', done: true, done_reason: 'stop', response: 'answer' };
  const task = { id: 'task-1', objective: 'a task', taskType: 'inference' as const, preferredModel: 'fixture' };
  const variants = [
    { ...valid, done: false }, { ...valid, done: 'true' }, { ...valid, done_reason: undefined },
    { ...valid, done_reason: 'length' }, { ...valid, done_reason: 'unexpected' },
    { ...valid, model: undefined }, { ...valid, model: 'a-different-model' }, { ...valid, model: 'fixture:latest:latest' },
    { ...valid, response: 123 }, { ...valid, response: '  ' },
  ];
  let payload: Record<string, unknown> = valid;
  let shouldThrow = false;
  const calls: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, redirect: init?.redirect });
    // A successful alternate response would conceal the first unconfirmed dispatch.
    if (!url.startsWith('http://localhost:11434/')) return Response.json({ model: 'fixture', text: 'alternate answer' });
    if (shouldThrow) throw new TypeError('connection closed after dispatch');
    return Response.json(payload);
  });
  for (const variant of variants) {
    payload = variant;
    calls.length = 0;
    const failed = await executeComputeTask(task);
    assert.equal(failed.status, 'failed', JSON.stringify(variant));
    assert.equal(failed.dispatchOutcome, 'unconfirmed');
    assert.equal(failed.text, undefined);
    assert.deepEqual(calls, [{ url: 'http://localhost:11434/api/generate', redirect: 'error' }]);
  }
  shouldThrow = true;
  calls.length = 0;
  assert.equal((await executeComputeTask(task)).status, 'failed');
  assert.equal(calls.length, 1, 'ambiguous dispatch never triggers fallback');
  shouldThrow = false;
  payload = valid;
  calls.length = 0;
  const result = await executeComputeTask(task);
  assert.equal(result.status, 'completed');
  assert.equal(result.dispatchOutcome, 'completed');
  assert.equal(result.model, 'fixture', 'requested identity remains distinct');
  assert.equal(result.servedModel, 'fixture:latest', 'actual served tag is preserved');
  assert.equal(result.text, 'answer');
  assert.equal(calls.length, 1);
});

void test('in-flight local compute output is withheld after endpoint or authorization drift', async (t) => {
  const environment = process.env;
  const configured = { OLLAMA_BASE_URL: 'http://localhost:11434', OLLAMA_AUTH_TOKEN: 'fixture', OLLAMA_AUTHORIZED: 'true', OLLAMA_MODELS: 'fixture' };
  process.env = { ...configured };
  t.after(() => { process.env = environment; });
  t.mock.method(console, 'warn', () => {});
  let change: Partial<NodeJS.ProcessEnv> = {};
  const request = t.mock.method(globalThis, 'fetch', async () => {
    Object.assign(process.env, change);
    return Response.json({ model: 'fixture', done: true, done_reason: 'stop', response: 'withheld output' });
  });
  const task = { id: 'task-1', objective: 'a task', taskType: 'inference' as const };
  for (const drift of [
    { OLLAMA_AUTHORIZED: 'false' }, { OLLAMA_AUTH_TOKEN: 'rotated-fixture' },
    { OLLAMA_BASE_URL: 'http://localhost:1234' }, { OLLAMA_MODELS: 'different-model' },
  ]) {
    process.env = { ...configured };
    change = drift;
    const result = await executeComputeTask(task);
    assert.equal(result.status, 'failed');
    assert.equal(result.text, undefined);
    assert.doesNotMatch(JSON.stringify(result), /withheld output|rotated-fixture/);
  }
  assert.equal(request.mock.callCount(), 4);
});

void test('compute pins one requested identity and releases only the currently authorized served identity', async (t) => {
  const environment = process.env;
  const configured = {
    OLLAMA_BASE_URL: 'http://localhost:11434', OLLAMA_AUTH_TOKEN: 'fixture', OLLAMA_AUTHORIZED: 'true', OLLAMA_MODELS: 'fixture',
    GLORIFIER_COMPUTE_WORKER_URL: 'https://worker.example.invalid', GLORIFIER_COMPUTE_WORKER_TOKEN: 'fixture', GLORIFIER_WORKER_MODELS: 'fixture',
  };
  process.env = { ...configured };
  t.after(() => { process.env = environment; });
  t.mock.method(console, 'warn', () => {});
  let currentModels = 'fixture:latest';
  let servedModel = 'fixture:latest';
  const dispatched: string[] = [];
  const request = t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    dispatched.push(JSON.parse(String(init?.body)).model);
    process.env.OLLAMA_MODELS = currentModels;
    return Response.json({ model: servedModel, done: true, done_reason: 'stop', response: 'answer' });
  });
  // A caller-supplied model must not be re-read between selection and dispatch.
  let reads = 0;
  const task = { id: 'task-pinned', objective: 'a task', taskType: 'inference' as const,
    get preferredModel() { return ++reads === 1 ? 'fixture' : 'not-authorized'; } };
  const result = await executeComputeTask(task);
  assert.equal(result.status, 'completed');
  assert.equal(result.model, 'fixture');
  assert.equal(result.servedModel, 'fixture:latest');
  assert.equal(reads, 1);

  for (const [catalog, actual] of [['fixture:other', 'fixture:latest'], ['fixture:latest', 'fixture:other']]) {
    process.env = { ...configured };
    currentModels = catalog;
    servedModel = actual;
    const refused = await executeComputeTask({ id: 'task-pinned', objective: 'a task', taskType: 'inference', preferredModel: 'fixture' });
    assert.equal(refused.status, 'failed');
    assert.equal(refused.dispatchOutcome, 'unconfirmed');
    assert.equal(refused.text, undefined);
  }
  assert.deepEqual(dispatched, ['fixture', 'fixture', 'fixture']);
  assert.equal(request.mock.callCount(), 3, 'never redispatch after refused release');
});

void test('independent worker results must bind the task ID, completion and actual served model', async (t) => {
  const environment = process.env;
  process.env = {
    GLORIFIER_COMPUTE_WORKER_URL: 'https://worker.example.invalid', GLORIFIER_COMPUTE_WORKER_TOKEN: 'fixture', GLORIFIER_WORKER_MODELS: 'fixture',
  };
  t.after(() => { process.env = environment; });
  t.mock.method(console, 'warn', () => {});
  const task = { id: 'task-1', objective: 'a task', taskType: 'inference' as const };
  const valid = { taskId: task.id, status: 'completed', model: 'fixture', servedModel: 'fixture', text: 'answer' };
  let payload: Record<string, unknown> = valid;
  const request = t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.redirect, 'error');
    assert.equal(JSON.parse(String(init?.body)).task.preferredModel, 'fixture', 'default model is pinned before dispatch');
    return Response.json(payload);
  });
  for (const variant of [
    { ...valid, taskId: 'different-task' }, { ...valid, status: 'failed' }, { ...valid, status: undefined },
    { ...valid, servedModel: undefined }, { ...valid, servedModel: 'different-model' },
    { ...valid, model: 'different-model' }, { ...valid, text: '' },
  ]) {
    payload = variant;
    const result = await executeComputeTask(task);
    assert.equal(result.status, 'failed');
    assert.equal(result.text, undefined);
  }
  payload = valid;
  const result = await executeComputeTask(task);
  assert.equal(result.status, 'completed');
  assert.equal(result.model, 'fixture');
  assert.equal(result.servedModel, 'fixture');
  assert.equal(request.mock.callCount(), 8);
});

void test('compute timeout remains armed through response-body consumption', async (t) => {
  const environment = process.env;
  process.env = { OLLAMA_BASE_URL: 'http://localhost:11434', OLLAMA_AUTH_TOKEN: 'fixture', OLLAMA_AUTHORIZED: 'true', OLLAMA_MODELS: 'fixture' };
  t.after(() => { process.env = environment; });
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  let closeBody: (() => void) | undefined;
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Response(new ReadableStream({
      start(controller) {
        closeBody = () => controller.close();
        signal?.addEventListener('abort', () => controller.error(new Error('fixture aborted')), { once: true });
      },
    }));
  });
  const task = executeComputeTask({ id: 'task-1', objective: 'a task', taskType: 'inference' });
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(2 ** 31 - 1);
  const aborted = signal?.aborted === true;
  if (!aborted) closeBody?.(); // Do not leave a hanging test on the defective baseline.
  const result = await task;
  assert.equal(aborted, true, 'timeout must cover body consumption');
  assert.equal(result.status, 'failed');
});

void test('compute rejects oversized responses before reporting a completed task', async (t) => {
  const environment = process.env;
  process.env = { OLLAMA_BASE_URL: 'http://localhost:11434', OLLAMA_AUTH_TOKEN: 'fixture', OLLAMA_AUTHORIZED: 'true', OLLAMA_MODELS: 'fixture' };
  t.after(() => { process.env = environment; });
  t.mock.method(console, 'warn', () => {});
  const payload = JSON.stringify({ model: 'fixture', done: true, done_reason: 'stop', response: 'x'.repeat(2 * 1024 * 1024) });
  let body = new Response(payload, { headers: { 'Content-Length': String(payload.length) } });
  const request = t.mock.method(globalThis, 'fetch', async () => body);
  const task = { id: 'task-1', objective: 'a task', taskType: 'inference' as const };
  assert.equal((await executeComputeTask(task)).status, 'failed', 'known oversized length');
  body = new Response(payload);
  assert.equal((await executeComputeTask(task)).status, 'failed', 'unknown length still bounded');
  assert.equal(request.mock.callCount(), 2);
});

void test('public status snapshots pass through the view that withholds error text and server addresses', () => {
  for (const path of [
    '/api/system/daemon',
    '/api/global-verification/status',
    '/api/opportunities/24x7/status',
    '/api/ai-web-network/status', // Carries the discovery runs, and with them their errors.
    '/api/compute',
    '/api/providers/discovery',
    '/api/model-network/status',
    '/api/internet-discovery/status',
  ]) {
    assert.match(anonymousRead(path), /publicStatusView\(/, path);
  }
  assert.match(anonymousRead('/api/autonomous-verification/status'), /getPublicAutonomousAuthenticationVerificationSnapshot\(/);
  assert.match(readRoute('/api/control-plane/integrations'), /publicStatusView\(/, 'any signed-in customer can read this one');
});

void test('a public status view keeps the state and withholds only error text and server addresses', () => {
  const snapshot = {
    state: 'DEGRADED',
    resources: [
      { name: 'worker', status: 'ready', endpoint: 'https://user:secret@worker.internal.example' },
      { name: 'busy', status: 'degraded', endpoint: 'https://busy.internal.example', reason: 'rate_limited' },
      { name: 'silent', status: 'offline', endpoint: '', reason: 'request failed for https://silent.internal.example' },
      { name: 'private', status: 'offline', endpoint: 'https://private.internal.example', reason: 'secret_stage_token' },
    ],
    mission: { status: 'skipped', reason: 'The owner has not approved it.' },
    nodesByType: { agent: 2, endpoint: 1 },
    components: [
      { name: 'global-verification', failures: 2, lastError: 'connect ECONNREFUSED 10.0.0.5:5432' },
      { name: 'agent-miner-observation', failures: 0, lastError: null },
    ],
    lastErrors: ['integration-control: password authentication failed for user "app"', 'provider-discovery: a: b', 'secret-stage-token: internal failure', { stack: 'secret-stack-value' }],
    authentication: { initialization: 'failed', error: 'Invalid PEM formatted message.', stack: 'secret-stack-value' },
    binance: { errorCode: -2015, error: 'Invalid API-key, IP, or permissions for action, request ip: 203.0.113.9' },
    recentRuns: [{ status: 'partial', details: { errors: ['github-issues: HTTP 403'], sources: ['github-issues'] } }],
    checkedAt: new Date(0),
  };
  const before = structuredClone(snapshot);
  const view = publicStatusView(snapshot);

  assert.deepEqual(view.components.map((component) => component.failures), [2, 0]);
  assert.match(String(view.components[0].lastError), /withheld/i);
  assert.equal(view.components[1].lastError, null, 'a component without an error must not look failed');
  assert.deepEqual(view.lastErrors.slice(0, 2), ['integration-control', 'provider-discovery']);
  for (const withheld of view.lastErrors.slice(2)) assert.match(String(withheld), /withheld/i);
  assert.deepEqual(view.recentRuns[0].details, { errors: ['github-issues'], sources: ['github-issues'] });
  assert.equal(view.binance.errorCode, -2015);
  assert.deepEqual(view.resources.slice(0, 2), [{ name: 'worker', status: 'ready' }, { name: 'busy', status: 'degraded', reason: 'rate_limited' }]);
  assert.match(String(view.resources[3].reason), /withheld/i);
  assert.match(String(view.resources[2].reason), /withheld/i, 'this can be what a private server said about itself');
  assert.deepEqual([view.mission, view.nodesByType], [snapshot.mission, snapshot.nodesByType]);
  assert.doesNotMatch(JSON.stringify(view), /10\.0\.0\.5|password|PEM|203\.0\.113\.9|HTTP 403|internal\.example|secret-stage-token|secret_stage_token|secret-stack-value/);
  assert.equal(JSON.parse(JSON.stringify(view)).checkedAt, '1970-01-01T00:00:00.000Z');
  assert.deepEqual(snapshot, before, 'the snapshot keeps its text for authorized callers');
});

void test('public provider reason codes remain useful without exposing private diagnostic text', () => {
  const reasonCodes = ['invalid_or_expired_api_key', 'api_key_forbidden_or_access_denied', 'quota_or_billing_limit',
    'quota_exhausted', 'rate_limited', 'provider_service_error', 'invalid_model_list_response'];
  const snapshot = reasonCodes.map(reason => ({ endpoint: 'https://private.example', reason }));
  assert.deepEqual(publicStatusView(snapshot), reasonCodes.map(reason => ({ reason })));
  assert.match(publicStatusView({ endpoint: 'https://private.example', reason: 'secret diagnosis' }).reason, /withheld/i);
});

void test('authentication policy snapshots cannot modify later private or public policy', () => {
  const expected = structuredClone(getAutonomousAuthenticationVerificationSnapshot().repairPolicy);
  const privateSnapshot = getAutonomousAuthenticationVerificationSnapshot();
  const publicSnapshot = getPublicAutonomousAuthenticationVerificationSnapshot();
  assert.deepEqual(Object.keys(publicSnapshot.authentication).sort(), ['error', 'initialization']);
  assert.ok('ownerBindingConfigured' in privateSnapshot.authentication);
  privateSnapshot.repairPolicy.automatic.push('fixture unwanted change');
  publicSnapshot.repairPolicy.humanRequired.length = 0;
  assert.deepEqual(getAutonomousAuthenticationVerificationSnapshot().repairPolicy, expected);
  assert.deepEqual(getPublicAutonomousAuthenticationVerificationSnapshot().repairPolicy, expected);
});

void test('miner startup observes rejection without blocking unrelated daemon initialization', () => {
  assert.match(server, /void startAgentMinerDaemon\(\)\?\.catch\(error => \{[\s\S]*?initial observation deferred/);
  assert.doesNotMatch(server, /await startAgentMinerDaemon\(/);
});

void test('legacy and federated A2A task reads remain requester-scoped', () => {
  assert.match(
    server,
    /app\.get\('\/api\/a2a\/tasks'[\s\S]*?await listA2ATasksForProtocol\(50, mayReadAllTasks \? undefined : requesterUid, mayReadAllTasks\)/,
    'legacy A2A task listing must be scoped to the authenticated requester',
  );
  assert.match(
    server,
    /app\.get\('\/api\/federated-a2a\/v3\/tasks'[\s\S]*?process\.env\.DATABASE_URL[\s\S]*?await listFederatedA2ATasksFromStore\(50, mayReadAllTasks \? undefined : requesterUid, mayReadAllTasks\)[\s\S]*?: listFederatedA2ATasks\(50, mayReadAllTasks \? undefined : requesterUid, mayReadAllTasks\)/,
    'federated A2A task listing must be scoped to the authenticated requester',
  );
  assert.match(
    server,
    /app\.get\('\/api\/federated-a2a\/v3\/tasks\/:id'[\s\S]*?process\.env\.DATABASE_URL[\s\S]*?await getFederatedA2ATaskFromStore[\s\S]*?: getFederatedA2ATask[\s\S]*?canAccessAgentTask/,
    'federated A2A task detail must support durable and memory-only requester-scoped reads',
  );
});

void test('agent and federated A2A task writes preserve owner attribution and durable failure handling', () => {
  assert.match(
    server,
    /app\.post\('\/api\/federated-a2a\/v3\/tasks'[\s\S]*?await createFederatedA2ATask[\s\S]*?Federated A2A v3 task persistence unavailable/,
    'federated A2A creation must await durable persistence and report write failures',
  );
  assert.match(
    server,
    /app\.get\('\/api\/agents\/tasks'[\s\S]*?listAgentTasks\(50, mayReadAllTasks \? undefined : requesterUid, mayReadAllTasks\)/,
    'agent task listing must pass an explicit owner/internal-service grant for unscoped reads',
  );
  assert.match(
    server,
    /app\.post\('\/api\/agents\/tasks'[\s\S]*?const defaultRequester = requestedRequester \?\? \(internalServiceRequest \? 'glorifier-internal-service' : 'human-owner'\)/,
    'internal agent task creation must be attributed to the internal service when no requester is supplied',
  );
  assert.match(
    server,
    /app\.post\('\/api\/federated-a2a\/v3\/tasks'[\s\S]*?const requestedRequester = body\.requesterAgentId \?\? \(isInternalServiceRequest\(req\) \? 'glorifier-internal-service' : undefined\)[\s\S]*?resolveAgentTaskRequester\(requesterUid, requestedRequester, mayOverrideRequester\)/,
    'federated A2A requester identity must be derived from authenticated context',
  );
  assert.match(
    server,
    /app\.post\('\/api\/a2a\/tasks', async[\s\S]*?const humanApproved = isAuthorizedA2AExecution\(Boolean\(auth && isOwner\(auth\)\), body\.approval\)/,
    'legacy A2A execution approval must be bound to an authenticated owner, not a request-body string alone',
  );
  assert.match(
    server,
    /app\.post\('\/api\/a2a\/tasks', async[\s\S]*?resolveAgentTaskRequester\(requesterUid, requestedRequester, mayOverrideRequester\)/,
    'legacy A2A requester identity must be derived from authenticated context',
  );
});

test('only exact A2A machine registration and token POSTs bypass user authentication', () => {
  for (const path of ['/a2a/oauth/register', '/a2a/oauth/token', '/api/a2a/oauth/token']) assert.equal(shouldBypassApiAuthentication('POST', path), true, path);
  for (const path of ['/a2a/oauth/clients/a2a-client-x/revoke', '/a2a/oauth/token/x', '/a2a/oauth/registerx', '/a2a/v1']) assert.equal(shouldBypassApiAuthentication('POST', path), false, path);
  assert.equal(shouldBypassApiAuthentication('DELETE', '/a2a/oauth/token'), false);
});

void test('machine credentials are routed only to the mounted A2A RPC path', () => {
  for (const path of ['/a2a/v1', '/a2a/v1/', '/a2a/v1//', '/A2A/V1', '/a2A/v1/']) {
    assert.equal(isA2AMachineRpcPath(path), true, path);
  }
  for (const path of ['/a2a/v10', '/a2a/v1/tasks', '/A2A/V1/TASKS', '/api/a2a/v1', '']) {
    assert.equal(isA2AMachineRpcPath(path), false, path);
  }
  assert.match(server, /if \(req\.method === 'POST' && isA2AMachineRpcPath\(req\.path \|\| ''\)\)/);
});

void test('Alpaca connect, verify and revoke refuse implicit or invalid environments', () => {
  for (const path of ['connect', 'verify', 'revoke']) {
    const route = routeRegistrations.find(source => source.includes(`/api/broker/alpaca/${path}'`));
    assert.ok(route);
    assert.match(route, /env !== 'paper' && env !== 'live'\) return apiError\(res, 400/);
    assert.doesNotMatch(route, /\? 'paper' : 'live'/);
  }
});
