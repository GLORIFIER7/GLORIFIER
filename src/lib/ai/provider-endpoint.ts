/** Validate a server-configured provider address before attaching any credential.
 * The address is configuration, not authorization or proof of zero cost.
 * HTTPS supports configured gateways; HTTP is reserved for literal loopback.
 */
export function parseProviderEndpoint(raw: string): URL {
  const invalid = () => new Error('invalid_provider_endpoint');
  const value = raw.trim();
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  // Reject ambiguous syntax even if URL parsing would silently normalize it.
  // Do not reveal untrusted configuration values or URL credentials in errors.
  if (!authority || /[\s\u0000-\u001f\u007f\\?#]/u.test(value) || authority.includes('@')) throw invalid();
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw invalid(); }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) throw invalid();
  if (parsed.protocol === 'https:') return parsed;
  // URL accepts alternate numeric IP encodings. Plaintext is deliberately
  // restricted to the documented literal spelling, not its normalized alias.
  if (parsed.protocol === 'http:' &&
      /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(authority)) return parsed;
  throw invalid();
}
