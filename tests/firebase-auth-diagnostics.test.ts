import { test } from 'node:test';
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
