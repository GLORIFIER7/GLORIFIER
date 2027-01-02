import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readConnectionRequest } from './connection-registry.ts';

const named = { provider: ' github ', displayName: 'GitHub' };

test('a registered connection names its service and starts unauthorized', () => {
  assert.deepEqual(readConnectionRequest(named), {
    provider: 'github', displayName: 'GitHub', authType: 'oauth2', status: 'pending_authorization', risk: 'medium', scopes: [],
    accountRef: null, expiresAt: null, lastVerifiedAt: null, requiresHumanApproval: true, metadata: {},
  });
  assert.equal(readConnectionRequest({ ...named, accountRef: ' ' }).accountRef, null);
  const full = { ...named, authType: 'api_key', status: 'authorized', risk: 'high', scopes: ['read', 7], accountRef: 9, expiresAt: '2027-02-01', requiresHumanApproval: false, metadata: { team: 'a' } };
  assert.deepEqual(readConnectionRequest(full), { ...full, provider: 'github', scopes: ['read', '7'], accountRef: '9', lastVerifiedAt: null });
});

test('a connection without a name, or in a state that nothing knows, is refused with the reason', () => {
  const refused: Array<[Record<string, unknown>, RegExp]> = [
    [{}, /^provider is required$/],
    [{ provider: 'github', displayName: ' ' }, /^displayName is required$/],
    [{ ...named, status: 'trusted' }, /^status must be one of: discovered, /],
    [{ ...named, risk: { level: 'low' } }, /^risk must be one of: low, medium, high, critical$/],
    [{ ...named, authType: 'password' }, /^authType must be one of: /],
    [{ ...named, expiresAt: 'soon' }, /^expiresAt must be a date$/],
    [{ ...named, provider: {} }, /^provider is required$/],
    [{ ...named, displayName: ['GitHub'] }, /^displayName is required$/],
    [{ ...named, accountRef: { id: 9 } }, /^accountRef must be text$/],
    [{ ...named, scopes: ['read', null] }, /^scopes must be a list of names$/],
    [{ ...named, scopes: [{ name: 'read' }] }, /^scopes must be a list of names$/],
    [{ ...named, scopes: 'read' }, /^scopes must be a list of names$/],
    [{ ...named, scopes: null }, /^scopes must be a list of names$/],
  ];
  for (const [body, message] of refused) assert.throws(() => readConnectionRequest(body), { message }, JSON.stringify(body));
});
