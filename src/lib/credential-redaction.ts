const REDACTED = '[REDACTED]';

/**
 * Remove the user info of every `scheme://user:password@host` in a text.
 *
 * The last `@` before whitespace, a query or a fragment ends the user info, so a password that
 * contains `/` or `@` is still removed; an `@` in a path only removes more than necessary.
 * Splitting first keeps the scan linear on hostile input.
 */
export function redactUrlCredentials(text: string): string {
  return text.split(/([\s?#]+)/).map((part) => {
    const scheme = part.indexOf('://');
    const at = part.lastIndexOf('@');
    return scheme === -1 || at < scheme + 3 ? part : `${part.slice(0, scheme + 3)}${REDACTED}${part.slice(at)}`;
  }).join('');
}

/**
 * Remove credentials from free text, such as an error message, before it is stored, shown or sent
 * to a provider: URL user info, private keys, authorization and cookie headers, named values (also
 * in JSON, or in JSON inside a JSON string) and the token formats that
 * isSafeRepositoryContributionInput refuses to send.
 *
 * Redact first and shorten afterwards: a cut can remove the part that identifies a credential.
 * Redacting twice changes nothing more.
 */
export function redactCredentials(text: string): string {
  return redactUrlCredentials(text)
    .replace(/-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END PGP PRIVATE KEY BLOCK-----|$)/g, REDACTED)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
    // An unquoted header value runs to the end of its line, including folded continuation lines.
    .replace(/(authorization|cookie)(?:\\*["'])?\s*[:=]\s*(?:\[REDACTED\]|"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*)/gi, `$1=${REDACTED}`)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    // Names match as a suffix, so GITHUB_TOKEN and clientSecret count. Quoted values are removed
    // whole: escaped quotes (JSON inside a string), then double, then single quotes.
    .replace(/((?:api|access|encryption|ingest|private|secret|signing)[ _-]?key|token|secret|passphrase|passw(?:or)?d)(?:\\*["'])?\s*[:=]+>?\s*(?:\[REDACTED\]|(\\+)"[\s\S]*?(?:(?<!\\)\2"|$)|"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|[^\s,;]+)/gi, `$1=${REDACTED}`)
    .replace(/\b(?:gh[opsur]_\w{20,}|github_pat_\w{20,}|sk-[\w-]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]{10,}|AIza[\w-]{30,})/g, REDACTED);
}
