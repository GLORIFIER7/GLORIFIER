import { pathToFileURL } from 'node:url';
import { verifyAuth0AccessToken } from '../src/lib/auth/auth0-token.ts';

const issuer = 'https://glorifier-github-dev.us.auth0.com/';
const audience = 'https://glorifier.pages.dev/audiences/github-m2m-canary';
const scope = 'read:canary';
const environmentName = 'auth0-m2m-readonly';
const environmentEndpoint = `https://api.github.com/repos/GLORIFIER7/GLORIFIER/environments/${environmentName}`;
const ownerId = 32674233;

const validClientId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const clock = () => Math.floor(Date.now() / 1000);

class CanaryError extends Error {}

export function canaryDiagnostic(error) {
  return error instanceof CanaryError ? error.message : 'unexpected verification failure';
}

export function hasCanaryEnvironmentProtection(environment, policies) {
  const reviewers = Array.isArray(environment?.protection_rules)
    ? environment.protection_rules.filter(rule => rule?.type === 'required_reviewers')
    : [];
  const approvers = reviewers[0]?.reviewers;
  const branches = policies?.branch_policies;
  return (
    environment?.name === environmentName &&
    environment?.can_admins_bypass === false &&
    environment?.deployment_branch_policy?.protected_branches === false &&
    environment?.deployment_branch_policy?.custom_branch_policies === true &&
    reviewers.length === 1 && reviewers[0]?.prevent_self_review === true &&
    Array.isArray(approvers) && approvers.length > 0 &&
    approvers.every(entry =>
      entry?.type === 'User' && Number.isSafeInteger(entry.reviewer?.id) && entry.reviewer.id > 0 && entry.reviewer.id !== ownerId) &&
    policies?.total_count === 1 && Array.isArray(branches) && branches.length === 1 &&
    branches[0]?.name === 'main' && branches[0]?.type === 'branch'
  );
}

export async function verifyCanaryEnvironment(fetcher = fetch) {
  const read = async url => {
    const response = await fetcher(url, {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Environment policy not readable');
    return response.json();
  };
  try {
    const [environment, policies] = await Promise.all([
      read(environmentEndpoint),
      read(`${environmentEndpoint}/deployment-branch-policies?per_page=100`),
    ]);
    if (hasCanaryEnvironmentProtection(environment, policies)) return;
  } catch {
    // Fail closed without logging API responses.
  }
  throw new CanaryError('protected environment policy could not be verified');
}

export async function acceptsCanaryToken(token, { clientId, fetcher, now = clock } = {}) {
  if (!validClientId(clientId) || typeof token !== 'string') return false;
  const principal = await verifyAuth0AccessToken(token, {
    fetcher,
    nowSeconds: now(),
    env: { AUTH0_ISSUER_BASE_URL: issuer, AUTH0_AUDIENCE: audience },
  });
  if (!principal || principal.sub !== `${clientId}@clients` ||
      !Number.isSafeInteger(principal.exp) || !Number.isSafeInteger(principal.iat) ||
      principal.exp <= now() || principal.exp <= principal.iat ||
      principal.exp - principal.iat > 300) return false;
  const audiences = Array.isArray(principal.aud) ? principal.aud : [principal.aud];
  if (audiences.length !== 1 || audiences[0] !== audience) return false;
  // Inspect the same, already signature-verified payload; never log it.
  const part = token.split('.')[1];
  if (!part) return false;
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return claims?.gty === 'client-credentials' && claims.azp === clientId && claims.scope === scope;
  } catch {
    return false;
  }
}

export async function runCanary({ clientId, secret, fetcher = fetch }) {
  if (!validClientId(clientId) || typeof secret !== 'string' || !secret.trim()) {
    throw new CanaryError('client ID or environment credential is missing or invalid');
  }
  let response;
  try {
    response = await fetcher(new URL('oauth/token', issuer), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials', client_id: clientId, client_secret: secret, audience, scope,
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new CanaryError('Auth0 token endpoint was unreachable');
  }
  if (!response.ok) throw new CanaryError('Auth0 rejected the token request');
  const body = await response.json().catch(() => null);
  const token = body?.access_token;
  if (typeof token !== 'string' || !await acceptsCanaryToken(token, {
    clientId,
    fetcher: (url, init) => fetcher(url, { ...init, redirect: 'error' }),
  })) throw new CanaryError('issued token did not match the canary contract');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === '--preflight') {
      await verifyCanaryEnvironment();
      console.log('Auth0 canary: protected main-only environment verified.');
    } else if (process.argv.length === 2) {
      await runCanary({ clientId: process.env.AUTH0_CANARY_CLIENT_ID, secret: process.env.AUTH0_CANARY_CLIENT_SECRET });
      console.log('Auth0 canary: signed five-minute token verified for the configured read-only client.');
    } else {
      throw new CanaryError('invalid canary invocation');
    }
  } catch (error) {
    console.error(`Auth0 canary: ${canaryDiagnostic(error)}.`);
    process.exitCode = 1;
  }
}
