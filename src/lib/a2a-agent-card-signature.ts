// A2A Agent Card signing (A2A 1.0 section 8.4): RFC 8785 canonical JSON of the
// card without its `signatures` field, signed as a detached-payload JWS with
// ES256. The private key is an operator-provided secret; nothing here creates
// or stores keys. Without a configured key, cards are served unsigned as before.

type JsonRecord = Record<string, unknown>;

export const A2A_AGENT_CARD_JWKS_PATH = '/.well-known/agent-card-jwks.json' as const;

export interface AgentCardSignature {
  protected: string;
  signature: string;
}

export interface AgentCardSigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: PublicSigningJwk;
}

export interface PublicSigningJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid: string;
  alg: 'ES256';
  use: 'sig';
}

export interface TrustedAgentCardKey {
  kid: string;
  jwk: { kty: string; crv: string; x: string; y: string };
  // Epoch milliseconds. A key outside its validity window, or revoked, is never used.
  notBefore?: number;
  notAfter?: number;
  revoked?: boolean;
}

export type AgentCardVerification =
  | { valid: true; kid: string }
  | { valid: false; reason: string };

const KID = /^[A-Za-z0-9._-]{1,64}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** RFC 8785 JSON Canonicalization Scheme for plain JSON values. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Canonical JSON numbers must be finite');
    // ECMAScript number serialization is the RFC 8785 number format.
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isRecord(value)) {
    // RFC 8785 sorts keys by UTF-16 code units, which is JavaScript string order.
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  throw new Error('Value is not representable as JSON');
}

// Repeated fields the A2A proto marks REQUIRED keep an empty array; every other
// empty repeated field is a default value and is omitted before signing.
const REQUIRED_CARD_LISTS = new Set(['supportedInterfaces', 'defaultInputModes', 'defaultOutputModes', 'skills']);
const REQUIRED_SKILL_LISTS = new Set(['tags']);

type CardPath = 'card' | 'skills' | 'capabilities' | 'extensions' | 'extension' | 'other';

function withoutDefaultLists(value: unknown, required: ReadonlySet<string> = new Set(), path: CardPath = 'other'): unknown {
  if (Array.isArray(value)) {
    if (path === 'skills') return value.map((item) => withoutDefaultLists(item, REQUIRED_SKILL_LISTS));
    if (path === 'extensions') return value.map((item) => withoutDefaultLists(item, undefined, 'extension'));
    return value.map((item) => withoutDefaultLists(item));
  }
  if (!isRecord(value)) return value;
  const out: JsonRecord = Object.create(null);
  for (const [key, child] of Object.entries(value)) {
    if (path === 'extension' && key === 'params') {
      // This is arbitrary extension-owned JSON, not a protobuf repeated field.
      out[key] = child;
      continue;
    }
    if (Array.isArray(child) && child.length === 0 && !required.has(key)) continue;
    const next: CardPath = path === 'card' && key === 'skills' ? 'skills'
      : path === 'card' && key === 'capabilities' ? 'capabilities'
      : path === 'capabilities' && key === 'extensions' ? 'extensions'
      : 'other';
    out[key] = withoutDefaultLists(child, undefined, next);
  }
  return out;
}

/**
 * The exact text an Agent Card signature covers: the card without `signatures`
 * and without default-valued (empty, non-required) repeated fields, in RFC 8785 form.
 */
export function agentCardSigningPayload(card: JsonRecord): string {
  const { signatures: _ignored, ...unsigned } = card;
  return canonicalJson(withoutDefaultLists(unsigned, REQUIRED_CARD_LISTS, 'card'));
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  if (!B64URL.test(value)) throw new Error('Invalid base64url');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const signingInput = (protectedHeader: string, payload: string) =>
  encoder.encode(protectedHeader + '.' + base64url(encoder.encode(payload)));

/**
 * Parses the operator's private signing key: a JSON EC P-256 JWK with `d` and a `kid`.
 * Returns null when no key is configured; throws when a configured key is malformed.
 */
export async function importAgentCardSigningKey(secret: string | undefined): Promise<AgentCardSigningKey | null> {
  if (secret === undefined || secret === '') return null;
  let jwk: unknown;
  try { jwk = JSON.parse(secret); } catch { throw new Error('Agent Card signing key is not JSON'); }
  if (!isRecord(jwk) || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.kid !== 'string' || !KID.test(jwk.kid)
    || ![jwk.x, jwk.y, jwk.d].every((v) => typeof v === 'string' && B64URL.test(v))) {
    throw new Error('Agent Card signing key must be an EC P-256 private JWK with a kid');
  }
  const privateKey = await crypto.subtle.importKey(
    'jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: false } as JsonWebKey,
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
  );
  const publicJwk: PublicSigningJwk = { kty: 'EC', crv: 'P-256', x: jwk.x as string, y: jwk.y as string, kid: jwk.kid, alg: 'ES256', use: 'sig' };
  // Refuse a key whose public half does not match its private half.
  const probe = encoder.encode('glorifier-agent-card-key-check');
  const publicKey = await crypto.subtle.importKey('jwk', publicJwk as JsonWebKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, probe);
  if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, signature, probe))) {
    throw new Error('Agent Card signing key halves do not match');
  }
  return { kid: jwk.kid, privateKey, publicJwk };
}

/** Returns the card with one ES256 signature over its canonical form. Existing signatures are replaced. */
export async function signAgentCard<T extends JsonRecord>(card: T, key: AgentCardSigningKey, jku?: string): Promise<T & { signatures: AgentCardSignature[] }> {
  const header = { alg: 'ES256', typ: 'JOSE', kid: key.kid, ...(jku ? { jku } : {}) };
  const protectedHeader = base64url(encoder.encode(JSON.stringify(header)));
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, signingInput(protectedHeader, agentCardSigningPayload(card)),
  );
  return { ...card, signatures: [{ protected: protectedHeader, signature: base64url(new Uint8Array(signature)) }] };
}

export function agentCardJwks(key: AgentCardSigningKey): { keys: PublicSigningJwk[] } {
  return { keys: [key.publicJwk] };
}

/**
 * Verifies that at least one signature on the card was made by a trusted, currently
 * valid key. Expired, not-yet-valid and revoked keys are never used.
 */
export async function verifyAgentCardSignature(card: unknown, trusted: readonly TrustedAgentCardKey[], now = Date.now()): Promise<AgentCardVerification> {
  if (!isRecord(card) || !Array.isArray(card.signatures) || card.signatures.length === 0) return { valid: false, reason: 'Agent Card is not signed' };
  const payload = agentCardSigningPayload(card);
  let reason = 'No signature verified';
  for (const entry of card.signatures) {
    if (!isRecord(entry) || typeof entry.protected !== 'string' || typeof entry.signature !== 'string') { reason = 'Malformed signature'; continue; }
    let header: unknown;
    try { header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64url(entry.protected))); } catch { reason = 'Malformed protected header'; continue; }
    if (!isRecord(header) || typeof header.alg !== 'string' || typeof header.kid !== 'string') { reason = 'Protected header must include alg and kid'; continue; }
    if (header.alg !== 'ES256') { reason = 'Unsupported signature algorithm'; continue; }
    const candidate = trusted.find((key) => key.kid === header.kid);
    if (!candidate) { reason = 'Signing key is not trusted'; continue; }
    if (candidate.revoked) { reason = 'Signing key is revoked'; continue; }
    if ((candidate.notBefore !== undefined && now < candidate.notBefore) || (candidate.notAfter !== undefined && now >= candidate.notAfter)) { reason = 'Signing key is outside its validity period'; continue; }
    let signatureBytes: Uint8Array<ArrayBuffer>;
    try { signatureBytes = fromBase64url(entry.signature); } catch { reason = 'Malformed signature'; continue; }
    try {
      const publicKey = await crypto.subtle.importKey('jwk', { kty: candidate.jwk.kty, crv: candidate.jwk.crv, x: candidate.jwk.x, y: candidate.jwk.y } as JsonWebKey,
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      if (await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, signatureBytes, signingInput(entry.protected, payload))) {
        return { valid: true, kid: candidate.kid };
      }
      reason = 'Signature does not match the Agent Card';
    } catch {
      reason = 'Trusted key could not be used';
    }
  }
  return { valid: false, reason };
}

// ES256 signatures are randomized, so the tag is weak and covers what the body
// means: the signed text of the card, and which key signs it.
async function discoveryTag(body: JsonRecord, key: AgentCardSigningKey | null): Promise<string> {
  const covered = canonicalJson([agentCardSigningPayload(body), key?.publicJwk ?? null]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(covered)));
  return 'W/"' + Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') + '"';
}

const matchesTag = (header: string | null, tag: string): boolean =>
  (header ?? '').split(',').some((value) => value.trim() === '*' || value.trim().replace(/^W\//, '') === tag.slice(2));

/**
 * Serves the Agent Card, signed when the operator configured a signing key, and the
 * matching public JWKS. A configured but unusable key fails closed rather than
 * serving an unsigned card that clients might expect to be signed.
 */
export async function serveAgentCardDiscovery(
  request: Request,
  card: JsonRecord,
  origin: string,
  signingSecret: string | undefined,
): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ ok: false, error: 'Method not allowed' }, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
  }
  let key: AgentCardSigningKey | null;
  try {
    key = await importAgentCardSigningKey(signingSecret);
  } catch {
    return Response.json({ ok: false, error: 'Agent Card signing is misconfigured' }, { status: 503, headers });
  }
  const isJwks = new URL(request.url).pathname === A2A_AGENT_CARD_JWKS_PATH;
  if (isJwks && !key) return Response.json({ ok: false, error: 'Not found' }, { status: 404, headers });
  const tag = await discoveryTag(isJwks && key ? agentCardJwks(key) : card, key);
  // A2A 1.0 section 8.6.1 asks for max-age and an ETag. Zero age: a cache must ask
  // again, so a rotated or revoked key is never served stale.
  const cacheable = { ...headers, 'Cache-Control': 'public, max-age=0, must-revalidate', ETag: tag };
  if (matchesTag(request.headers.get('If-None-Match'), tag)) return new Response(null, { status: 304, headers: cacheable });
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...cacheable, 'Content-Type': 'application/json' } });
  }
  const body = isJwks && key ? agentCardJwks(key) : key ? await signAgentCard(card, key, origin + A2A_AGENT_CARD_JWKS_PATH) : card;
  return Response.json(body, { headers: cacheable });
}
