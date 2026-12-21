import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { createRequireAuthentication } from '../auth/backend-auth';
import { registerGeasPolicyPreview } from './geas-policy-preview-route';

test('GEAS preview HTTP registration requires authentication and never authorizes execution', { timeout: 5000 }, async t => {
  const app = express();
  app.use(express.json());
  const principal = { uid: 'fixture-reviewer' } as DecodedIdToken;
  registerGeasPolicyPreview(app, createRequireAuthentication(async request =>
    request.get('authorization') === 'Bearer synthetic-fixture' ? principal : null,
  ));
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `http://127.0.0.1:${address.port}/api/governance/evaluate`;
  const post = (body: unknown, authorization?: string) => fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify(body),
  });
  const low = { actorType: 'agent', action: 'read.repository', risk: 'low' };
  const anonymous = await post(low);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('www-authenticate'), 'Bearer');
  assert.equal((await post(low, 'Bearer invalid')).status, 401);
  for (const [body, expected] of [
    [low, 'allow'],
    [{ ...low, action: '   ' }, 'deny'],
    [{ ...low, risk: undefined }, 'deny'],
    [{ ...low, actorType: 'system', risk: 'critical', humanAuthorized: true }, 'require_approval'],
    [{ ...low, action: 'payment.capture', evidenceVerified: true }, 'require_approval'],
  ] as const) {
    const response = await post(body, 'Bearer synthetic-fixture');
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.result.decision, expected);
    assert.equal(payload.result.executionAuthorized, false);
  }
});
