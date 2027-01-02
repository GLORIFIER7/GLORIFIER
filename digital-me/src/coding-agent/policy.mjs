import {validateAiFleetDiff} from '../../../scripts/ai-fleet-diff-policy.mjs';

// What the coding agent may read and change. The limits on a whole change are those of the
// existing AI diff policy; the paths below are the ones the repository guard keeps for the owner.
// A model never decides any of this.
const OWNER_ONLY = [
  /(^|\/)\.github(?:\/|$)/i,
  /(^|\/)\.claude(?:\/|$)/i,
  /(^|\/)\.opencode(?:\/|$)/i,
  /(^|\/)(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|AGENT_RUNTIME\.md|opencode\.json)$/i,
  // These change what git and GitHub show of a file, so they could hide a part of a change from its reviewer.
  /(^|\/)\.git(?:attributes|modules)$/i,
  /(^|\/)\.env(?:\.[^/]*)?$/i,
  /(^|\/)\.dev\.vars$/i,
  /(^|\/)wrangler\.(?:jsonc?|toml)$/i,
  /(^|\/)(?:database|db|supabase)\/(?:.*\/)?migrations?(?:\/|$)/i,
  /(^|\/)services\/neural\/db\/(?:.*\/)?migrations?(?:\/|$)/i,
  /(^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|uv\.lock|Cargo\.lock|Gemfile\.lock)$/i,
  /\.(?:pem|key|p12|pfx)$/i,
];
const CREDENTIAL_FILES = [
  /(^|\/)\.env(?!\.example$)(?:\.[^/]*)?$/i,
  /(^|\/)\.dev\.vars$/i,
  /(^|\/)\.(?:npmrc|pypirc|netrc|git-credentials)$/i,
  /(^|\/)\.(?:ssh|aws)(?:\/|$)/i,
  /(^|\/)(?:secrets?|credentials?)(?:\/|$)/i,
  /(^|\/)(?:id_rsa|id_ed25519|id_ecdsa)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
];
// Exact token formats. Ordinary code that only speaks of tokens must stay readable.
const CREDENTIALS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/,
  /\bgh[opsur]_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_\w{20,}\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bxox[abprs]-[\w-]{10,}\b/,
  /\bnpm_[A-Za-z0-9]{30,}\b/,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s:/@]+:[^\s/@$<{]+@/i,
];

/** A clean path inside the repository, or null. */
export function workspacePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 300 || [...path].some(sign => sign < ' ' || sign === '\x7f' || sign === '\\')) return null;
  const clean = path.startsWith('./') ? path.slice(2) : path;
  if (clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) return null;
  const parts = clean.split('/');
  return parts.some(part => part === '' || part === '.' || part === '..' || /^\.(?:git|hg|svn)$/i.test(part)) ? null : clean;
}

export function isReadable(path) {
  const clean = workspacePath(path);
  return clean !== null && !CREDENTIAL_FILES.some(pattern => pattern.test(clean));
}

export function isWritable(path) {
  const clean = workspacePath(path);
  // The way to GitHub refuses a percent sign in an address, so such a file could never be published.
  return clean !== null && !clean.includes('%') && isReadable(clean) && !OWNER_ONLY.some(pattern => pattern.test(clean)) &&
    validateAiFleetDiff({files: [{path: clean, additions: 1, deletions: 0}]}).allowed;
}

export function containsCredential(text) {
  return CREDENTIALS.some(pattern => pattern.test(text));
}

const HIDDEN = '(left out: looks like a credential)';
/** The same text without credentials, for what a command prints. A key may have lost its start or its end. */
export function withoutCredentials(text) {
  const open = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, HIDDEN)
    .replace(/^[\s\S]*-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/, HIDDEN);
  return CREDENTIALS.reduce((rest, pattern) => rest.replace(new RegExp(pattern, `${pattern.flags}g`), HIDDEN), open);
}

/** Judges the finished change as a whole. The caller computes `files` and `diffText` from git. */
export function reviewChange({files, diffText}) {
  const verdict = validateAiFleetDiff({files, diffText});
  if (!verdict.allowed) return {allowed: false, reason: verdict.reason, ...(verdict.path ? {path: verdict.path} : {})};
  const locked = files.find(file => !isWritable(file.path));
  if (locked) return {allowed: false, reason: 'protected_path_requires_human_change', path: locked.path};
  const added = diffText.split('\n').filter(line => line.startsWith('+')).join('\n');
  if (containsCredential(added)) return {allowed: false, reason: 'credential_in_change'};
  return {allowed: true, reason: null};
}
