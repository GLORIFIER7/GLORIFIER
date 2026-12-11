// Turns a scheduler failure into a short code that is safe to print in a public
// Actions log. Every failure used to print the same DISPATCHER_RUNTIME_DENIED,
// so a full Neon database (SQLSTATE 53100) looked the same as a policy refusal.
// Only fixed labels and standard error codes are returned, never message text,
// because messages can echo connection strings or other secrets.
const POLICY = 'DISPATCHER_RUNTIME_DENIED';

export function dispatcherFailureReason(error) {
  if (error?.message === POLICY) return { reason: 'policy_check' };
  const code = typeof error?.code === 'string' ? error.code : '';
  // Node system errors such as ECONNREFUSED, ETIMEDOUT or EPIPE. Checked first,
  // because five-letter ones like EPIPE also fit the SQLSTATE shape below, and
  // no Postgres SQLSTATE class starts with E.
  if (/^E[A-Z]{2,20}$/.test(code)) return { reason: 'network', code };
  // Postgres SQLSTATE codes are exactly five digits or upper-case letters.
  if (/^[0-9A-Z]{5}$/.test(code)) return { reason: 'database', sqlstate: code };
  return { reason: 'unexpected' };
}
