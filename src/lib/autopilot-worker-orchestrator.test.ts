import assert from 'node:assert/strict';
import test from 'node:test';
import { runCloudflareAutopilotCycle } from './autopilot-worker-orchestrator';
import type { WorkerAutopilotLeaseFence } from './autopilot-worker-store';
import type { AutopilotMission } from './autopilot-mission-control';

const freeEnvironment = {
  GLORIFIER_PROVIDER: 'cloudflare_workers_ai',
  GLORIFIER_WORKERS_AI_MODEL: '@cf/google/gemma-4-26b-a4b-it',
  GLORIFIER_WORKERS_PLAN: 'free',
  GLORIFIER_WORKERS_PLAN_VERIFIED: 'true',
  GLORIFIER_WORKERS_AI_FREE_ONLY: 'true',
  GLORIFIER_ENABLE_INFERENCE: 'true',
  GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS: 'false',
  GLORIFIER_PAID_INFERENCE_AUTHORIZED: 'false',
  GLORIFIER_API_TOKEN: 'test-neural-api-token',
  APP_STATE_HYPERDRIVE: { connectionString: 'postgresql://worker.example.test/glorifier' },
  GLORIFIER_NEURAL: { fetch: async (_request: Request) => new Response('{}') },
};

function missionFixture(): AutopilotMission {
  return {
    id: 'mission-001',
    requester: 'glorifier-internal-service',
    idempotencyKey: 'request-001',
    title: 'Inspect release readiness',
    objective: 'Inspect the current release readiness using read-only evidence.',
    status: 'queued' as const,
    verificationState: 'not-started' as const,
    version: 1,
    steps: [],
    evidenceRefs: [],
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: '2026-11-17T00:01:00.000Z',
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
  };
}

function storeFixture(mission: AutopilotMission = missionFixture()) {
  const state: { mission: AutopilotMission; initialized: number; recovered: number; claimed: number; saved: Array<{ mission: AutopilotMission; expectedVersion: number }> } = { mission, initialized: 0, recovered: 0, claimed: 0, saved: [] };
  return {
    state,
    store: {
      async initialize() { state.initialized += 1; },
      async create() { throw new Error('not used'); },
      async get() { return state.mission; },
      async list() { return []; },
      async save(next: AutopilotMission, expectedVersion: number, fence: WorkerAutopilotLeaseFence) {
        assert.deepEqual(fence, {
          owner: state.mission.leaseOwner, expiresAt: state.mission.leaseExpiresAt,
          expectedStatus: state.mission.status,
        });
        state.saved.push({ mission: next, expectedVersion });
        state.mission = { ...next, version: expectedVersion + 1 };
        return state.mission;
      },
      async claimNext(workerId: string, leaseMs: number, observedAt: string) {
        state.claimed += 1;
        assert.equal(workerId, 'glorifier-cloudflare-autopilot');
        assert.equal(leaseMs, 10 * 60_000);
        assert.ok(Number.isFinite(Date.parse(observedAt)));
        if (state.mission.status !== 'queued') return null;
        state.mission = {
          ...state.mission,
          status: state.mission.steps.length > 0 ? 'executing' : 'planning',
          version: state.mission.version + 1,
          leaseOwner: workerId,
          leaseExpiresAt: new Date(Date.parse(observedAt) + leaseMs).toISOString(),
          updatedAt: observedAt,
        };
        return state.mission;
      },
      async renewLease() { return state.mission; },
      async recoverExpired() { state.recovered += 1; return 0; },
    },
  };
}

test('Autopilot scheduler stays fail-closed and does not touch Neon while Workers Free is unverified', async () => {
  let storeCreated = false;
  let neuralCalls = 0;
  const result = await runCloudflareAutopilotCycle({
    ...freeEnvironment,
    GLORIFIER_WORKERS_PLAN: 'unverified',
  } as never, {
    createStore: () => { storeCreated = true; throw new Error('must not be called'); },
    fetchNeural: async () => { neuralCalls += 1; return new Response('{}'); },
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'workers-free-plan-not-verified');
  assert.equal(storeCreated, false);
  assert.equal(neuralCalls, 0);
});

test('Autopilot scheduler requires NEURAL to independently attest the same free-only provider configuration', async () => {
  const fixture = storeFixture();
  const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fixture.store as never,
    fetchNeural: async (request) => {
      assert.equal(request.method, 'GET');
      return Response.json({
        eligible: false,
        reason: 'workers-ai-provider-not-configured',
        provider: 'cloudflare_workers_ai',
      });
    },
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'neural-free-provider-not-ready');
  assert.equal(fixture.state.initialized, 0);
  assert.equal(fixture.state.claimed, 0);
});

test('Autopilot executes one bounded read-only analysis and persists it as pending external verification', async () => {
  const fixture = storeFixture();
  const requests: Request[] = [];
  const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fixture.store as never,
    fetchNeural: async (request) => {
      requests.push(request);
      if (request.method === 'GET') {
        return Response.json({
          eligible: true,
          provider: 'cloudflare_workers_ai',
          model: '@cf/google/gemma-4-26b-a4b-it',
          workersPlan: 'free',
          workersPlanVerified: true,
          freeOnly: true,
          inferenceEnabled: true,
          externalDataEgress: false,
          paidInferenceAuthorized: false,
        });
      }
      return Response.json({
        status: 'VERIFIED',
        provider: 'cloudflare_workers_ai',
        result: 'Read-only result: inspect CI, mission persistence, and current deployment provenance.',
        evidence: ['provider:cloudflare_workers_ai:response-received', 'execution:inference'],
        message: 'Provider returned a result; factual correctness is not independently verified.',
      });
    },
  });

  assert.equal(result.status, 'planned');
  assert.equal(result.missionId, 'mission-001');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].headers.get('authorization'), 'Bearer test-neural-api-token');
  assert.equal(requests[1].headers.get('cf-connecting-ip'), null);
  const task = await requests[1].json() as Record<string, unknown>;
  assert.equal(task.action_class, 'read_only');
  assert.equal(task.require_approval, false);
  assert.equal(typeof task.task, 'string');
  assert.match(String(task.task), /untrusted/i);
  assert.equal(fixture.state.initialized, 1);
  assert.equal(fixture.state.recovered, 1);
  assert.equal(fixture.state.claimed, 1);
  assert.equal(fixture.state.saved.length, 2);
  const reserved = fixture.state.saved[0];
  assert.equal(reserved.expectedVersion, 2);
  assert.equal(reserved.mission.status, 'executing');
  assert.equal(reserved.mission.steps.length, 1);
  assert.equal(reserved.mission.steps[0].status, 'running');
  assert.equal(reserved.mission.steps[0].toolArguments?.correlationId, requests[1].headers.get('x-correlation-id'));
  const saved = fixture.state.saved[1];
  assert.equal(saved.expectedVersion, 3);
  assert.equal(saved.mission.status, 'blocked');
  assert.equal(saved.mission.verificationState, 'pending-external-evidence');
  assert.equal(saved.mission.steps.length, 1);
  assert.equal(saved.mission.steps[0].effect, 'read-only');
  assert.equal(saved.mission.steps[0].status, 'completed');
  assert.match(saved.mission.steps[0].objective, /Read-only result/);
  assert.equal(saved.mission.leaseOwner, undefined);
  assert.equal(saved.mission.leaseExpiresAt, undefined);
});

test('Autopilot does not send mission content containing credential-like values to NEURAL', async () => {
  const fixture = storeFixture({
    ...missionFixture(),
    objective: 'Review this config: OPENAI_API_KEY=sk-test-secret-value',
  });
  let taskRequests = 0;
  const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fixture.store as never,
    fetchNeural: async (request) => {
      if (request.method === 'GET') {
        return Response.json({ eligible: true, provider: 'cloudflare_workers_ai', model: '@cf/google/gemma-4-26b-a4b-it', workersPlan: 'free', workersPlanVerified: true, freeOnly: true, inferenceEnabled: true, externalDataEgress: false, paidInferenceAuthorized: false });
      }
      taskRequests += 1;
      return Response.json({});
    },
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'mission-content-sensitive');
  assert.equal(taskRequests, 0);
  assert.equal(fixture.state.claimed, 1);
  assert.equal(fixture.state.saved.length, 1);
  assert.equal(fixture.state.saved[0].mission.status, 'blocked');
});

test('Autopilot rejects provider responses that do not match the verified free provider', async () => {
  const fixture = storeFixture();
  const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fixture.store as never,
    fetchNeural: async (request) => request.method === 'GET'
      ? Response.json({ eligible: true, provider: 'cloudflare_workers_ai', model: '@cf/google/gemma-4-26b-a4b-it', workersPlan: 'free', workersPlanVerified: true, freeOnly: true, inferenceEnabled: true, externalDataEgress: false, paidInferenceAuthorized: false })
      : Response.json({ status: 'VERIFIED', provider: 'openai', result: 'Unexpected provider result.', evidence: ['execution:inference'] }),
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'unexpected-provider-response');
  assert.equal(fixture.state.saved.length, 2);
  assert.equal(fixture.state.saved[1].mission.status, 'reconciliation-required');
  assert.equal(fixture.state.saved[1].mission.steps[0].status, 'reconciliation-required');
  assert.equal(fixture.state.saved[1].mission.verificationState, 'reconciliation-required');
});

test('Autopilot does not treat the Workers Free plan label as proof without a separate attestation', async () => {
  let storeCreated = false;
  const result = await runCloudflareAutopilotCycle({
    ...freeEnvironment,
    GLORIFIER_WORKERS_PLAN_VERIFIED: 'false',
  } as never, {
    createStore: () => { storeCreated = true; throw new Error('must not be called'); },
    fetchNeural: async () => new Response('{}'),
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'workers-free-plan-attestation-not-verified');
  assert.equal(storeCreated, false);
});

test('Autopilot does not send a credential-like mission title to NEURAL', async () => {
  const fixture = storeFixture({ ...missionFixture(), title: 'OPENAI_API_KEY=sk-test-secret-value' });
  let taskRequests = 0;
  const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fixture.store as never,
    fetchNeural: async (request) => request.method === 'GET'
      ? Response.json({ eligible: true, provider: 'cloudflare_workers_ai', model: '@cf/google/gemma-4-26b-a4b-it', workersPlan: 'free', workersPlanVerified: true, freeOnly: true, inferenceEnabled: true, externalDataEgress: false, paidInferenceAuthorized: false })
      : (taskRequests += 1, Response.json({ status: 'VERIFIED', provider: 'cloudflare_workers_ai', result: 'Read-only result.', evidence: ['provider:cloudflare_workers_ai:response-received', 'execution:inference'] })),
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'mission-content-sensitive');
  assert.equal(taskRequests, 0);
  assert.equal(fixture.state.saved.length, 1);
});
test('Autopilot readiness Service Binding is bounded by an outer timeout', async () => {
  const pending = runCloudflareAutopilotCycle(freeEnvironment as never, {
    fetchNeural: async () => new Promise<Response>(() => undefined),
    readinessTimeoutMs: 10,
  } as never);
  const outcome = await Promise.race([
    pending,
    new Promise<'watchdog-expired'>(resolve => setTimeout(() => resolve('watchdog-expired'), 100)),
  ]);
  if (outcome === 'watchdog-expired') assert.fail('NEURAL readiness timeout did not settle.');
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'neural-readiness-probe-failed');
});

test('Autopilot task Service Binding timeout records an unknown outcome and releases its lease', async () => {
  const fixture = storeFixture();
  let dispatchedSignal: AbortSignal | undefined;
  const pending = runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fixture.store as never,
    taskTimeoutMs: 10,
    fetchNeural: async (request: Request) => {
      if (request.method === 'GET') return readinessFixture();
      dispatchedSignal = request.signal;
      return new Promise<Response>(() => undefined);
    },
  } as never);
  const outcome = await Promise.race([
    pending,
    new Promise<'watchdog-expired'>(resolve => setTimeout(() => resolve('watchdog-expired'), 100)),
  ]);
  if (outcome === 'watchdog-expired') assert.fail('NEURAL task timeout did not settle.');
  assert.equal(outcome.status, 'blocked');
  assert.equal(outcome.reason, 'neural-task-outcome-unknown');
  assert.equal(dispatchedSignal?.aborted, true, 'request abort is best-effort, not proof of remote cancellation');
  assert.equal(fixture.state.saved.length, 2);
  const saved = fixture.state.saved[1].mission;
  assert.equal(saved.status, 'reconciliation-required');
  assert.equal(saved.verificationState, 'reconciliation-required');
  assert.equal(saved.leaseOwner, undefined);
  assert.equal(saved.leaseExpiresAt, undefined);
  assert.equal(saved.nextRunAt, undefined);
  assert.equal(saved.steps.length, 1);
  assert.equal(saved.steps[0].status, 'reconciliation-required');
  assert.equal(saved.steps[0].attemptCount, 1);
  assert.deepEqual(saved.steps[0].evidenceRefs, []);
  assert.match(saved.lastError ?? '', /outcome is unknown/i);
});

test('Autopilot rejects JSON null and releases the claimed mission', async () => {
  const fixture = storeFixture();
  const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fixture.store as never,
    fetchNeural: async (request) => request.method === 'GET'
      ? Response.json({ eligible: true, provider: 'cloudflare_workers_ai', model: '@cf/google/gemma-4-26b-a4b-it', workersPlan: 'free', workersPlanVerified: true, freeOnly: true, inferenceEnabled: true, externalDataEgress: false, paidInferenceAuthorized: false })
      : Response.json(null),
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'neural-response-invalid');
  assert.equal(fixture.state.saved.length, 2);
  assert.equal(fixture.state.saved[1].mission.status, 'reconciliation-required');
  assert.equal(fixture.state.saved[1].mission.steps[0].status, 'reconciliation-required');
  assert.equal(fixture.state.saved[1].mission.leaseOwner, undefined);
});
test('Autopilot scheduler uses requester-scoped internal-service access, never cross-requester access', async () => {
  let receivedAccess: { requester: string; allowAll?: boolean; source?: string } | null = null;
  const fixture = storeFixture();
  await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: (_binding, access) => {
      receivedAccess = access;
      return fixture.store as never;
    },
    fetchNeural: async (request) => request.method === 'GET'
      ? Response.json({
          eligible: true,
          provider: 'cloudflare_workers_ai',
          model: '@cf/google/gemma-4-26b-a4b-it',
          workersPlan: 'free',
          workersPlanVerified: true,
          freeOnly: true,
          inferenceEnabled: true,
          externalDataEgress: false,
          paidInferenceAuthorized: false,
        })
      : Response.json({
          status: 'VERIFIED',
          provider: 'cloudflare_workers_ai',
          result: 'Read-only result.',
          evidence: ['provider:cloudflare_workers_ai:response-received', 'execution:inference'],
        }),
  });

  assert.deepEqual(receivedAccess, {
    requester: 'glorifier-internal-service',
    allowAll: false,
    source: 'internal-service',
  });
});

test('an elapsed analysis result cannot publish after the planning lease ends', async () => {
  const fixture = storeFixture();
  let now = '2026-11-17T00:00:00.000Z';
  const previousSave = fixture.store.save;
  const fencedStore = {
    ...fixture.store,
    async save(next: AutopilotMission, version: number, fence: WorkerAutopilotLeaseFence) {
      assert.ok(fence);
      assert.equal(fence.owner, fixture.state.mission.leaseOwner);
      assert.equal(fence.expectedStatus, fixture.state.saved.length === 0 ? 'planning' : 'executing');
      assert.equal(fence.expiresAt, fixture.state.mission.leaseExpiresAt);
      if (Date.parse(fence.expiresAt) <= Date.parse(now)) return null;
      return previousSave(next, version, fence);
    },
  };
  const response = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fencedStore as never,
    now: () => now,
    fetchNeural: async (request) => {
      if (request.method === 'GET') return Response.json({
        eligible: true, provider: 'cloudflare_workers_ai', model: freeEnvironment.GLORIFIER_WORKERS_AI_MODEL,
        workersPlan: 'free', workersPlanVerified: true, freeOnly: true, inferenceEnabled: true,
        externalDataEgress: false, paidInferenceAuthorized: false,
      });
      now = '2026-11-17T00:10:00.000Z';
      return Response.json({
        status: 'VERIFIED', provider: 'cloudflare_workers_ai', result: 'One elapsed bounded analysis.',
        evidence: ['provider:cloudflare_workers_ai:response-received', 'execution:inference'],
      });
    },
  });
  assert.equal(response.status, 'blocked');
  assert.equal(response.reason, 'mission-version-conflict');
  assert.equal(fixture.state.saved.length, 1);
  assert.equal(fixture.state.mission.status, 'executing');
  assert.equal(fixture.state.mission.steps[0].status, 'running');
});


const readinessFixture = () => Response.json({
  eligible: true, provider: 'cloudflare_workers_ai', model: freeEnvironment.GLORIFIER_WORKERS_AI_MODEL,
  workersPlan: 'free', workersPlanVerified: true, freeOnly: true, inferenceEnabled: true,
  externalDataEgress: false, paidInferenceAuthorized: false,
});

test('Autopilot refuses to start analysis unless the exact claimed lease durably reserves the attempt', async () => {
  for (const variant of ['cancelled', 'version', 'owner', 'expired', 'missing', 'unavailable'] as const) {
    const fixture = storeFixture();
    const start = '2026-11-17T00:00:00.000Z';
    let posts = 0;
    let attempts = 0;
    const store = {
      ...fixture.store,
      async save(next: AutopilotMission, version: number, fence: WorkerAutopilotLeaseFence) {
        attempts += 1;
        assert.equal(next.status, 'executing');
        assert.equal(next.steps[0].status, 'running');
        assert.equal(version, 2);
        assert.deepEqual(fence, { owner: 'glorifier-cloudflare-autopilot', expiresAt: '2026-11-17T00:10:00.000Z', expectedStatus: 'planning' });
        if (variant === 'unavailable') throw new Error('database unavailable');
        // The store's atomic predicate refuses cancelled, replaced, expired, or absent rows.
        return null;
      },
    };
    const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
      createStore: () => store as never,
      now: () => start,
      fetchNeural: async request => {
        if (request.method === 'GET') return readinessFixture();
        posts += 1;
        throw new Error('must not dispatch a stale or unverified lease');
      },
    });
    assert.equal(attempts, 1, variant);
    assert.equal(posts, 0, variant);
    assert.equal(fixture.state.saved.length, 0, variant);
    assert.equal(result.status, variant === 'unavailable' ? 'unavailable' : 'blocked', variant);
    assert.equal(result.reason, variant === 'unavailable' ? 'autopilot-worker-cycle-failed' : 'mission-version-conflict', variant);
  }
});

test('Autopilot records lost POST response as ambiguous and never retries the analysis', async () => {
  const fixture = storeFixture();
  let posts = 0;
  const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fixture.store as never,
    fetchNeural: async request => {
      if (request.method === 'GET') return readinessFixture();
      posts += 1;
      throw new Error('connection lost after send');
    },
  });
  assert.equal(posts, 1);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'neural-task-outcome-unknown');
  assert.equal(fixture.state.saved.length, 2);
  assert.equal(fixture.state.mission.status, 'reconciliation-required');
  assert.equal(fixture.state.mission.steps[0].status, 'reconciliation-required');
});


test('a reservation returned after lease expiry does not dispatch and stays available for recovery', async () => {
  const fixture = storeFixture();
  let now = '2026-11-17T00:00:00.000Z';
  const fencedStore = {
    ...fixture.store,
    async save(next: AutopilotMission, version: number, fence: WorkerAutopilotLeaseFence) {
      const saved = await fixture.store.save(next, version, fence);
      now = fence.expiresAt;
      return saved;
    },
  };
  let posts = 0;
  const result = await runCloudflareAutopilotCycle(freeEnvironment as never, {
    createStore: () => fencedStore as never,
    now: () => now,
    fetchNeural: async request => {
      if (request.method === 'GET') return readinessFixture();
      posts += 1;
      throw new Error('must not dispatch after reservation expiry');
    },
  });
  assert.equal(posts, 0);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'mission-version-conflict');
  assert.equal(fixture.state.saved.length, 1);
  assert.equal(fixture.state.mission.status, 'executing');
});

test('readiness response byte cap cancels an unending stream before a mission is claimed', async () => {
  const fixture = storeFixture();
  let cancelled = false;
  let chunks = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { chunks++; controller.enqueue(new TextEncoder().encode('é'.repeat(2048))); },
    cancel() { cancelled = true; },
  });
  const result = await runCloudflareAutopilotCycle(freeEnvironment, {
    createStore: () => fixture.store as never,
    fetchNeural: async () => new Response(body),
    readinessTimeoutMs: 100,
  });
  assert.equal(result.reason, 'neural-readiness-probe-failed');
  assert.equal(fixture.state.claimed, 0);
  assert.equal(cancelled, true);
  assert.ok(chunks <= 4, 'do not consume unbounded data or rely on character rather than byte length');
});

test('post-dispatch oversized and invalidly encoded response streams quarantine the mission', async () => {
  for (const bytes of [new Uint8Array(32_769), Uint8Array.of(255)]) {
    const fixture = storeFixture();
    let cancelled = false;
    let posts = 0;
    const result = await runCloudflareAutopilotCycle(freeEnvironment, {
      createStore: () => fixture.store as never,
      fetchNeural: async request => {
        if (request.method === 'GET') return readinessFixture();
        posts++;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(bytes); },
          cancel() { cancelled = true; },
        }));
      },
      taskTimeoutMs: 100,
    });
    assert.equal(result.reason, 'neural-task-outcome-unknown');
    assert.equal(cancelled, true);
    assert.equal(posts, 1);
    assert.equal(fixture.state.mission.status, 'reconciliation-required');
    assert.equal(fixture.state.mission.verificationState, 'reconciliation-required');
    assert.deepEqual(fixture.state.mission.evidenceRefs, []);
  }
});

test('non-success POST without authoritative terminal evidence is quarantined', async () => {
  for (const status of [429, 500, 503]) {
    const fixture = storeFixture();
    let cancelled = false;
    let posts = 0;
    const result = await runCloudflareAutopilotCycle(freeEnvironment, {
      createStore: () => fixture.store as never,
      fetchNeural: async request => {
        if (request.method === 'GET') return readinessFixture();
        posts++;
        return new Response(new ReadableStream<Uint8Array>({
          cancel() { cancelled = true; },
        }), { status });
      },
    });
    assert.equal(result.reason, 'neural-task-outcome-unknown');
    assert.equal(cancelled, true);
    assert.equal(posts, 1);
    assert.equal(fixture.state.mission.status, 'reconciliation-required');
    assert.deepEqual(fixture.state.mission.steps[0].evidenceRefs, []);
  }
});

test('timeout during body consumption cancels the body and quarantines the attempt', async () => {
  const fixture = storeFixture();
  let cancelled = false;
  const result = await runCloudflareAutopilotCycle(freeEnvironment, {
    createStore: () => fixture.store as never,
    fetchNeural: async request => request.method === 'GET' ? readinessFixture() :
      new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } })),
    taskTimeoutMs: 10,
  });
  assert.equal(result.reason, 'neural-task-outcome-unknown');
  assert.equal(cancelled, true);
  assert.equal(fixture.state.mission.status, 'reconciliation-required');
});

test('a replaced mission version after dispatch is never overwritten by the stale worker', async () => {
  const fixture = storeFixture();
  const originalSave = fixture.store.save;
  let attempts = 0;
  let dispatches = 0;
  const replacedStore = {
    ...fixture.store,
    async save(next: AutopilotMission, version: number, fence: WorkerAutopilotLeaseFence) {
      attempts++;
      if (fixture.state.mission.version !== version) return null;
      return originalSave(next, version, fence);
    },
  };
  const result = await runCloudflareAutopilotCycle(freeEnvironment, {
    createStore: () => replacedStore as never,
    fetchNeural: async request => {
      if (request.method === 'GET') return readinessFixture();
      dispatches++;
      fixture.state.mission = {
        ...fixture.state.mission,
        version: fixture.state.mission.version + 1,
        status: 'reconciliation-required',
        verificationState: 'reconciliation-required',
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        lastError: 'Concurrent recovery owns this mission.',
      };
      return Response.json({
        status: 'VERIFIED', provider: 'cloudflare_workers_ai', result: 'Late response.',
        evidence: ['provider:cloudflare_workers_ai:response-received', 'execution:inference'],
      });
    },
  });
  assert.equal(result.reason, 'mission-version-conflict');
  assert.equal(attempts, 2, 'reserve once and attempt final CAS once');
  assert.equal(dispatches, 1);
  assert.equal(fixture.state.mission.lastError, 'Concurrent recovery owns this mission.');
  assert.equal(fixture.state.mission.status, 'reconciliation-required');
  assert.equal(fixture.state.saved.length, 1);
});

test('a stalled stream cancellation cannot hold the Worker cycle past its deadline', async () => {
  const fixture = storeFixture();
  let cancelCount = 0;
  const result = await runCloudflareAutopilotCycle(freeEnvironment, {
    createStore: () => fixture.store as never,
    fetchNeural: async request => request.method === 'GET' ? readinessFixture() :
      new Response(new ReadableStream<Uint8Array>({
        cancel() {
          cancelCount++;
          return new Promise<void>(() => undefined);
        },
      })),
    taskTimeoutMs: 10,
  });
  assert.equal(result.reason, 'neural-task-outcome-unknown');
  assert.equal(cancelCount, 1);
  assert.equal(fixture.state.mission.status, 'reconciliation-required');
});
