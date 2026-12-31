import {
  validateAuthenticationRejection, validateIdentityResponse, validateOperationalSummary, validateRuntimeVerification,
} from './cloudflare-production-smoke.mjs';

const base = 'https://glorifier.pages.dev';
const checks = [
  { name: 'cloudflare-frontend', url: new URL('/', base).toString(), kind: 'html' },
  { name: 'cloudflare-worker-health', url: new URL('/api/health', base).toString(), kind: 'json', validate: body => body.ok === true && body.status === 'worker-ready' && body.layer === 'cloudflare-worker' },
  // A proxy denial cannot prove that the Worker enforced authentication.
  { name: 'cloudflare-app-state-auth-boundary', url: new URL('/api/app-state', base).toString(), kind: 'protected', validate: validateAuthenticationRejection },
  // Domain identity is intentionally deferred until funding; validate the explicit
  // not-ready contract without pretending the organization identity is ready.
  { name: 'cloudflare-identity-readiness', url: new URL('/api/identity', base).toString(), kind: 'identity', validate: validateIdentityResponse },
  { name: 'cloudflare-operational-reports', url: new URL('/api/reports/summary', base).toString(), kind: 'json', validate: validateOperationalSummary },
  { name: 'cloudflare-runtime-verification', url: new URL('/api/runtime-verification', base).toString(), kind: 'json', validate: validateRuntimeVerification }
];

const results = [];
for (const check of checks) {
  const started = Date.now();
  const requestTimeoutMs = check.name === 'cloudflare-operational-reports' ? 35_000 : 10_000;
  let status = 0;
  try {
    // Allow 15s for Neon wake-up plus up to three 5s read-only statements and transport margin.
    // Keep every unrelated smoke probe on its original 10s deadline.
    const response = await fetch(check.url, { redirect: 'error', headers: { accept: 'application/json,text/html' }, signal: AbortSignal.timeout(requestTimeoutMs) });
    status = response.status;
    const text = await response.text();
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    let body = null;
    if (contentType === 'application/json') {
      try { body = JSON.parse(text); } catch {}
    }
    // The protected route and identity each bind the HTTP status to the body.
    const valid = check.kind === 'html'
      ? status === 200 && contentType === 'text/html'
      : contentType === 'application/json' && body !== null &&
        (check.kind === 'protected' || check.kind === 'identity'
          ? Boolean(check.validate(body, status))
          : status === 200 && Boolean(check.validate(body)));
    results.push({ name: check.name, url: check.url, status, ok: valid, latencyMs: Date.now() - started,
      deferred: check.kind === 'identity' && valid && status === 503 });
  } catch {
    // Assertion failures may contain remote-controlled values. Log only local labels and status.
    results.push({ name: check.name, url: check.url, status, ok: false, latencyMs: Date.now() - started });
  }
}

for (const result of results) console.log(JSON.stringify(result));
const identity = results.find(result => result.name === 'cloudflare-identity-readiness');
if (identity?.deferred) {
  console.warn('IDENTITY READINESS DEFERRED: canonical domain is intentionally unconfigured pending funding; the endpoint remains not-ready.');
} else if (identity && !identity.ok) {
  console.error('IDENTITY READINESS BLOCKER: invalid identity response or unavailable endpoint.');
  console.error('Do not substitute the workers.dev hostname or claim organization identity is verified without domain control.');
}
const failures = results.filter(result => !result.ok);
if (failures.length) {
  console.error('CLOUDFLARE PRODUCTION VERIFICATION FAILED: ' + failures.map(result => result.name).join(', '));
  process.exit(1);
}
console.log('CLOUDFLARE PRODUCTION VERIFICATION PASSED');
