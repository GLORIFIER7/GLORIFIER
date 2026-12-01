// Emit fixed diagnostic categories only. UI messages and network bodies must never enter logs.
const knownMessages = new Map<string, string>([
  ['Email or password is incorrect.', 'CREDENTIALS_REJECTED'],
  ['No account exists for this email.', 'ACCOUNT_NOT_FOUND'],
  ['Please enter a valid email address.', 'INVALID_EMAIL'],
  ['This sign-in method is not enabled in Firebase yet.', 'SIGN_IN_METHOD_DISABLED'],
  ['Firebase configuration is invalid. Please check the production Firebase configuration.', 'FIREBASE_CONFIG_INVALID'],
  ['Too many attempts. Please wait and try again.', 'RATE_LIMITED'],
]);

const isObservedRejection = (status: number | undefined): boolean =>
  typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;

export const classifyFirebaseSignInFailure = (status: number | undefined, alerts: readonly string[]): string => {
  if (!isObservedRejection(status)) {
    return 'FIREBASE_REJECTION_NOT_OBSERVED';
  }
  if (alerts.length !== 1) return 'UNKNOWN_FIREBASE_REJECTION';
  return knownMessages.get(alerts[0]) ?? 'UNKNOWN_FIREBASE_REJECTION';
};
