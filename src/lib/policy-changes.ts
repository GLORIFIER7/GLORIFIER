import type { MonetizationPolicy } from '../types';

/**
 * Holds the newest policy. A screen can finish a slow request long after it opened, with a handler from
 * back then: its change must be added to the policy of now, not to the one that the handler still knows.
 */
export function createPolicyHolder(initial: MonetizationPolicy) {
  let current = initial;
  return {
    replace(policy: MonetizationPolicy): MonetizationPolicy {
      current = policy;
      return current;
    },
    change(changes: Partial<MonetizationPolicy>): MonetizationPolicy {
      current = { ...current, ...changes };
      return current;
    },
  };
}

/** Where a changed policy is saved: Firestore rules know Firebase accounts only. */
export function policyStore(authProvider: 'firebase' | 'auth0' | undefined): 'firestore' | 'app-state' | null {
  if (!authProvider) return null;
  return authProvider === 'firebase' ? 'firestore' : 'app-state';
}
