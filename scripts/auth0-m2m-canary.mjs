import { pathToFileURL } from 'node:url';
import { verifyAuth0AccessToken } from '../src/lib/auth/auth0-token.ts';

const issuer = 'https://glorifier-github-dev.us.auth0.com/';
const audience = 'https://glorifier.pages.dev/audiences/github-m2m-canary';
const clientId = '1xBViVpLwlssX70FeIIqOIgIBCftvKgU';
const scope = 'read:canary';

export async function acceptsCanaryToken(token, options = {}) {
  const principal = await verifyAuth0AccessToken(token, {
    ...options,
    env: { AUTH0_ISSUER_BASE_URL: issuer, AUTH0_AUDIENCE: audience },
  });
  if (!principal || principal.sub !== `${clientId}@clients` ||
      !Number.isSafeInteger(principal.exp) || !Number.isSafeInteger(principal.iat) ||
      principal.exp <= principal.iat || principal.exp - principal.iat > 300) return false;
  const audiences = Array.isArray(principal.aud) ? principal.aud : [principal.aud];
  if (audiences.length !== 1 || audiences[0] !== audience) return false;
  // Inspect the same, already signature-verified payload; never log it.
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  return claims.gty === 'client-credentials' && claims.azp === clientId && claims.scope === scope;
}

export async function runCanary({ secret, fetcher = fetch }) {
  if (!secret) throw new Error('Canary credential is not configured.');
  const request = await fetcher(new URL('oauth/token', issuer), {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials', client_id: clientId, client_secret: secret, audience, scope,
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!request.ok) throw new Error('Auth0 rejected the canary token request.');
  const { access_token: token } = await request.json();
  if (typeof token !== 'string' || !await acceptsCanaryToken(token, {
    fetcher: (url, init) => fetcher(url, { ...init, redirect: 'error' }),
  })) throw new Error('The issued token failed canary validation.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runCanary({ secret: process.env.AUTH0_CANARY_CLIENT_SECRET });
    console.log('Auth0 canary: signed five-minute token verified for the pinned read-only client.');
  } catch {
    console.error('Auth0 canary: verification failed; no token or credential logged.');
    process.exitCode = 1;
  }
}
