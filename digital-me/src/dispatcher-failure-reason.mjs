// Turns a scheduler failure into a short code that is safe to print in a public
// Actions log. Every failure used to print the same DISPATCHER_RUNTIME_DENIED,
// so a full Neon database (SQLSTATE 53100) looked the same as a policy refusal.
// Only fixed labels and standard error codes are returned, never message text,
// because messages can echo connection strings or other secrets.
const POLICY = 'DISPATCHER_RUNTIME_DENIED';
const SOURCE = 'SCHEDULER_SOURCE_DENIED';
const EVIDENCE = 'DISPATCHER_GITHUB_EVIDENCE_DENIED';

// A signed-main refusal names the check that refused (for example
// RULE_TYPE_REQUIRED_SIGNATURES when main's ruleset lost that rule). Only the
// fixed labels set by our own evidence reader are printed.
function sourceReason(cause) {
  const check = cause?.message === EVIDENCE && typeof cause.code === 'string' ? cause.code : '';
  return /^[A-Z]{2,20}(?:_[A-Z]{2,20}){1,5}$/.test(check)
    ? { reason: 'source_check', check } : { reason: 'source_check' };
}

export function dispatcherFailureReason(error) {
  if (error?.message === POLICY) return { reason: 'policy_check' };
  if (error?.message === SOURCE) return sourceReason(error.cause);
  const code = typeof error?.code === 'string' ? error.code : '';
  // Node system errors such as ECONNREFUSED, ETIMEDOUT or EPIPE. Checked first,
  // because five-letter ones like EPIPE also fit the SQLSTATE shape below, and
  // no Postgres SQLSTATE class starts with E.
  if (/^E[A-Z]{2,20}(?:_[A-Z]{2,20})?$/.test(code)) return { reason: 'network', code };
  // Postgres SQLSTATE codes are exactly five digits or upper-case letters.
  if (/^[0-9A-Z]{5}$/.test(code)) return { reason: 'database', sqlstate: code };
  const check = lostDatabase(error?.message);
  return check ? { reason: 'database', check } : { reason: 'unexpected' };
}

// The pg client reports a dropped, hanging or slow database by message alone, with
// no code. Only these exact messages are known; what is printed is our own label.
function lostDatabase(message) {
  switch (message) {
    case 'Connection terminated':
    case 'Connection terminated unexpectedly':
    case 'Client has encountered a connection error and is not queryable':
      return 'CONNECTION_LOST';
    case 'timeout expired': return 'CONNECT_TIMEOUT';
    case 'Query read timeout': return 'QUERY_TIMEOUT';
    default: return '';
  }
}
