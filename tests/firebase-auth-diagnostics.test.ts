import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { classifyFirebaseSignInFailure } from './e2e/firebase-auth-diagnostics.ts';

test('classifies only observed Firebase rejection and exact known UI messages', () => {
  const cases = [
    ['Email or password is incorrect.', 'CREDENTIALS_REJECTED'],
    ['No account exists for this email.', 'ACCOUNT_NOT_FOUND'],
    ['Please enter a valid email address.', 'INVALID_EMAIL'],
    ['This sign-in method is not enabled in Firebase yet.', 'SIGN_IN_METHOD_DISABLED'],
    ['Firebase configuration is invalid. Please check the production Firebase configuration.', 'FIREBASE_CONFIG_INVALID'],
    ['Too many attempts. Please wait and try again.', 'RATE_LIMITED'],
  ];
  for (const [message, category] of cases) {
    assert.equal(classifyFirebaseSignInFailure(400, [message]), category);
  }
});

test('fails closed for missing, ambiguous, unrelated, and sensitive-looking text', () => {
  for (const messages of [[], ['user@example.invalid token=abc'], ['Email or password is incorrect. secret=abc'], ['Email or password is incorrect.', 'Too many attempts. Please wait and try again.'], ['Email or password is incorrect.', 'unrecognized alert']]) {
    assert.equal(classifyFirebaseSignInFailure(400, messages), 'UNKNOWN_FIREBASE_REJECTION');
  }
});

test('never attributes a failure to Firebase when no rejecting response was observed', () => {
  for (const status of [undefined, 200, 302, 600, NaN, 400.5]) {
    assert.equal(classifyFirebaseSignInFailure(status, ['Email or password is incorrect.']), 'FIREBASE_REJECTION_NOT_OBSERVED');
  }
});


// A malformed configured URL must fail before a browser response callback is registered.
test('validates frontend origin before registering the response observer', () => {
  const spec = readFileSync(new URL('./e2e/production.spec.ts', import.meta.url), 'utf8');
  const origin = spec.indexOf('const frontendOrigin = new URL(frontendUrl).origin;');
  const observer = spec.indexOf('const observe = (response: Response) => {');
  const registration = spec.indexOf("page.on('response', observe);");
  assert.ok(origin >= 0 && origin < observer && observer < registration);
  const callback = spec.slice(observer, registration);
  assert.doesNotMatch(callback, /new URL\(frontendUrl\)/);
  assert.match(callback, /url\.origin === frontendOrigin/);
});

test('reload uses bounded DOM readiness and retains session persistence and logout verification', () => {
  const spec = readFileSync(new URL('./e2e/production.spec.ts', import.meta.url), 'utf8');
  const reloadStart = spec.indexOf('await page.reload(');
  const reloadEnd = spec.indexOf("test('mobile navigation remains usable'");
  assert.ok(reloadStart >= 0, 'reload anchor not found in spec');
  assert.ok(reloadEnd > reloadStart, 'mobile navigation anchor not found after reload in spec');
  const reload = spec.slice(reloadStart, reloadEnd);
  assert.match(reload, /page\.reload\(\{ waitUntil: 'domcontentloaded', timeout: 30_000 \}\)/);
  assert.doesNotMatch(reload, /networkidle/);
  assert.match(reload, /expect\(page\.getByRole\('button', \{ name: \/sign out\/i \}\)\)\.toBeVisible\(\)/);
  assert.match(reload, /expect\(refreshedSession\.status\)\.toBe\(200\)/);
  assert.match(reload, /expect\(refreshedSession\.body\.authenticated\)\.toBe\(true\)/);
  assert.match(reload, /expect\(\[401, 403\]\)\.toContain\(postLogout\.status\)/);
});
