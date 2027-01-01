// Offline comparison of isolated provider audit receipts. Trusted pins must
// come from independent review of the protected runs, never from input lines.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isEvidenceTimestampFresh } from './interoperability-evidence-policy.mjs';

const targets = { aws: 'audit-role', azure: 'audit-subscription', gcp: 'audit-project' };
const fields = ['schema', 'provider', 'target', 'observed_at', 'source_revision', 'repository_id',
  'owner_id', 'ref', 'protected_ref', 'identity_verified', 'capabilities', 'budget', 'status', 'error'];
const failures = new Set(['IDENTITY_UNVERIFIED', 'AUTH_DENIED', 'SCOPE_MISMATCH',
  'READ_UNVERIFIED', 'PERMISSION_DENIED', 'BUDGET_UNKNOWN', 'BUDGET_DENIED']);
const exact = (record, keys) => record !== null && typeof record === 'object' && !Array.isArray(record)
  && Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));

function check(row, revision, now) {
  if (!exact(row, fields) || row.schema !== 'glorifier.cloud-audit.v1'
      || !exact(row.capabilities, ['scope_verified', 'read_verified'])
      || !exact(row.budget, ['additional_usd', 'limits_verified', 'entitled', 'paid_fallback_disabled'])) return 'MALFORMED';
  if (row.source_revision !== revision || row.target !== targets[row.provider]
      || row.repository_id !== '1377237797' || row.owner_id !== '32674233'
      || row.ref !== 'refs/heads/main' || row.protected_ref !== true) return 'WRONG_SCOPE';
  if (!isEvidenceTimestampFresh(row.observed_at, { live: true, now })
      || new Date(row.observed_at).toISOString() !== row.observed_at) return 'INVALID_TIME';
  if (row.status === 'BLOCKED' && failures.has(row.error)) return row.error;
  if (row.status !== 'OBSERVED' || row.error !== null) return 'MALFORMED';
  if (row.identity_verified !== true) return 'IDENTITY_UNVERIFIED';
  if (row.capabilities.scope_verified !== true) return 'SCOPE_MISMATCH';
  if (row.capabilities.read_verified !== true) return 'READ_UNVERIFIED';
  const budget = row.budget;
  if (Object.values(budget).includes(null)) return 'BUDGET_UNKNOWN';
  if (budget.additional_usd !== 0 || budget.limits_verified !== true
      || budget.entitled !== true || budget.paid_fallback_disabled !== true) return 'BUDGET_DENIED';
  return 'OBSERVED';
}

export function evaluateCloudAudits(lines, { revision, pins, now = Date.now() } = {}) {
  const base = { complete: false, inferenceVerified: false, executionAuthorized: false };
  const invalid = { ...base, error: 'INVALID_AUDIT_SET' };
  if (!Array.isArray(lines) || lines.length > 3 || !Number.isSafeInteger(now)
      || typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)) return invalid;
  const providers = { aws: 'MISSING', azure: 'MISSING', gcp: 'MISSING' };
  for (const line of lines) {
    if (typeof line !== 'string' || line.length > 4096 || Buffer.byteLength(line) > 4096) return invalid;
    let row;
    try { row = JSON.parse(line); } catch { return invalid; }
    if (typeof row?.provider !== 'string' || !Object.hasOwn(targets, row.provider)
        || providers[row.provider] !== 'MISSING' || JSON.stringify(row) !== line) return invalid;
    const digest = createHash('sha256').update(line).digest('hex');
    providers[row.provider] = pins && Object.hasOwn(pins, row.provider) && pins[row.provider] === digest
      ? check(row, revision, now) : 'UNBOUND';
  }
  return { ...base, providers, complete: Object.values(providers).every(status => status === 'OBSERVED') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [revision, aws, azure, gcp, ...extra] = process.argv.slice(2);
    if (extra.length) throw new Error();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 3 * 4097) throw new Error();
      chunks.push(chunk);
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    const lines = text ? text.replace(/\n$/, '').split('\n') : [];
    const result = evaluateCloudAudits(lines, { revision, pins: { aws, azure, gcp } });
    console.log(JSON.stringify(result));
    if (!result.complete) process.exitCode = 1;
  } catch {
    console.error('Cloud audit input refused');
    process.exitCode = 1;
  }
}
