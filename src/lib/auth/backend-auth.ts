import { timingSafeEqual } from 'node:crypto';
import { getApps, initializeApp, cert, applicationDefault } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import type { NextFunction, Request, Response } from 'express';
import { configuredAuth0Issuer, tokenClaimsAuth0Issuer, verifyAuth0AccessToken } from './auth0-token';

let adminReady = false;

function firebaseConfigurationPresent(): boolean {
  return Boolean(
    getApps().length ||
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ||
    (process.env.FIREBASE_CLIENT_EMAIL?.trim() && process.env.FIREBASE_PRIVATE_KEY?.trim()) ||
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  );
}

function getAdminAuth() {
  if (!getApps().length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
    if (raw) {
      const serviceAccount = JSON.parse(raw);
      initializeApp({ credential: cert(serviceAccount) });
    } else if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
      initializeApp({
        credential: cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
        })
      });
    } else {
      initializeApp({ credential: applicationDefault() });
    }
  }
  adminReady = true;
  return getAuth();
}

export async function initializeAuthenticationBackend() {
  try {
    const auth0Configured = Boolean(configuredAuth0Issuer() && process.env.AUTH0_AUDIENCE?.trim());
    if (firebaseConfigurationPresent() || !auth0Configured) {
      getAdminAuth();
    } else {
      // Auth0-only deployments must not require Firebase Admin credentials at startup.
      adminReady = false;
    }
    return authenticationStatus();
  } catch (error) {
    adminReady = false;
    throw error;
  }
}

export interface AuthenticatedRequest extends Request {
  auth?: DecodedIdToken;
}

/** The sign-in service could not say whether the token is good. Nobody is signed in or out by this. */
export class AuthenticationUnavailableError extends Error {}

const SIGN_IN_CHECK_LIMIT_MS = 10_000;

/**
 * Checks a Firebase token against Google, for a limited time: Firebase Admin sets no limit of its
 * own when it fetches the public keys, so a Google that never answers would hold every request.
 */
async function verifyFirebaseToken(token: string): Promise<DecodedIdToken> {
  let limit: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      getAdminAuth().verifyIdToken(token, true),
      new Promise<never>((_resolve, reject) => {
        limit = setTimeout(() => reject(new AuthenticationUnavailableError('The sign-in service did not answer.')), SIGN_IN_CHECK_LIMIT_MS);
      }),
    ]);
  } catch (error) {
    // Firebase Admin reports a failed key download with the code of a malformed token, so only
    // its message tells the two apart.
    const { code, message } = error as { code?: unknown; message?: unknown };
    if (String(code).startsWith('app/network-') || /^Error (?:while making request|fetching)\b/.test(String(message))) {
      throw new AuthenticationUnavailableError('The sign-in service could not be reached.');
    }
    throw error;
  } finally {
    clearTimeout(limit);
  }
}

/** Resolves to null for a missing or refused token, and rejects when it could not be checked. */
export async function verifyBearerToken(req: Request): Promise<DecodedIdToken | null> {
  const header = req.get('authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  if (!token) return null;
  try {
    if (tokenClaimsAuth0Issuer(token)) {
      const principal = await verifyAuth0AccessToken(token);
      const configuredAudience = process.env.AUTH0_AUDIENCE?.trim();
      if (!principal || !configuredAudience) return null;
      // Auth0 roles/owner-like claims are intentionally not copied into Firebase custom-claim fields.
      // Normalize the verified audience array to the configured API audience expected by the
      // existing DecodedIdToken-compatible middleware contract.
      return {
        uid: principal.uid,
        sub: principal.sub,
        iss: principal.iss,
        aud: configuredAudience,
        ...(principal.email && principal.email_verified === true ? { email: principal.email } : {}),
        ...(typeof principal.email_verified === 'boolean' ? { email_verified: principal.email_verified } : {}),
        iat: principal.iat,
        exp: principal.exp,
      } as unknown as DecodedIdToken;
    }
    return await verifyFirebaseToken(token);
  } catch (error) {
    if (error instanceof AuthenticationUnavailableError) throw error;
    return null;
  }
}

/** Never true while no secret is configured. */
export function matchesSecret(supplied: string | undefined, configured: string | undefined): boolean {
  if (!configured?.trim() || !supplied?.trim()) return false;
  const expectedBytes = Buffer.from(configured.trim(), 'utf8');
  const suppliedBytes = Buffer.from(supplied.trim(), 'utf8');
  return expectedBytes.length === suppliedBytes.length &&
    timingSafeEqual(expectedBytes, suppliedBytes);
}

export function isInternalServiceRequest(req: Request): boolean {
  // Internal identity must be proven by the configured shared secret. Caller-controlled
  // marker, Host, forwarded-host, and network-address values are not authentication.
  return matchesSecret(req.get('x-glorifier-internal-token'), process.env.GLORIFIER_INTERNAL_SERVICE_TOKEN);
}

export type TokenVerifier = (req: Request) => Promise<DecodedIdToken | null>;

function respondAuthenticationRequired(res: Response, message: string) {
  res.setHeader('WWW-Authenticate', 'Bearer');
  return res.status(401).json({ ok: false, error: message });
}

/** Refused all the same, but signing in again would not help. */
const respondAuthenticationUnavailable = (res: Response) =>
  res.status(503).json({ ok: false, error: 'Authentication unavailable' });

export function createRequireAuthentication(verify: TokenVerifier = verifyBearerToken) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (isInternalServiceRequest(req)) {
      req.auth = undefined;
      return next();
    }
    verify(req).then((decoded) => {
      if (!decoded) return respondAuthenticationRequired(res, 'Authentication required');
      req.auth = decoded;
      next();
    }).catch(() => respondAuthenticationUnavailable(res));
  };
}

export const requireAuthentication = createRequireAuthentication();

export function isOwner(decoded: DecodedIdToken | null | undefined): boolean {
  if (!decoded || typeof decoded !== 'object') return false;
  const ownerUid = process.env.GLORIFIER_OWNER_UID?.trim();
  const ownerEmail = process.env.GLORIFIER_OWNER_EMAIL?.trim().toLowerCase();
  const claims = decoded as DecodedIdToken & { owner?: boolean; admin?: boolean; role?: string };
  return Boolean(
    claims.owner === true ||
    claims.admin === true ||
    claims.role === 'owner' ||
    (ownerUid && decoded.uid === ownerUid) ||
    (ownerEmail && decoded.email_verified === true &&
      typeof decoded.email === 'string' && decoded.email.toLowerCase() === ownerEmail)
  );
}

export function createRequireOwner(verify: TokenVerifier = verifyBearerToken) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    verify(req).then((decoded) => {
      if (!decoded) return res.status(401).json({ ok: false, error: 'Authentication required' });
      if (!isOwner(decoded)) return res.status(403).json({ ok: false, error: 'Owner authorization required' });
      req.auth = decoded;
      next();
    }).catch(() => respondAuthenticationUnavailable(res));
  };
}

export const requireOwner = createRequireOwner();

export function createRequireOwnerOrInternalService(verify: TokenVerifier = verifyBearerToken) {
  const requireVerifiedOwner = createRequireOwner(verify);
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (isInternalServiceRequest(req)) {
      req.auth = undefined;
      return next();
    }
    return requireVerifiedOwner(req, res, next);
  };
}

export const requireOwnerOrInternalService = createRequireOwnerOrInternalService();

export function authenticationStatus() {
  const auth0Configured = Boolean(configuredAuth0Issuer() && process.env.AUTH0_AUDIENCE?.trim());
  const firebaseConfigured = firebaseConfigurationPresent() || adminReady;
  return {
    backendVerification: adminReady || auth0Configured,
    providerConfigured: firebaseConfigured || auth0Configured,
    provider: firebaseConfigured && auth0Configured ? 'Firebase Authentication + Auth0' : auth0Configured ? 'Auth0' : 'Firebase Authentication',
    auth0Configured,
    mode: firebaseConfigured && auth0Configured
      ? 'Firebase ID token + revocation check; optional Auth0 RS256 access token'
      : auth0Configured
        ? 'Auth0 RS256 access token'
        : 'Firebase ID token + revocation check',
    ownerBindingConfigured: Boolean(process.env.GLORIFIER_OWNER_UID || process.env.GLORIFIER_OWNER_EMAIL),
    rule: 'Authentication and authorization are evaluated separately.'
  };
}
