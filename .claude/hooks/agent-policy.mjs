import path from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PROTECTED_PATHS = [
  // Repository policy and agent instructions must not be editable by the agents they constrain.
  /(^|\/)\.github(?:\/|$)/i,
  /(^|\/)\.claude(?:\/|$)/i,
  /(^|\/)\.opencode(?:\/|$)/i,
  /(^|\/)(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|AGENT_RUNTIME\.md|opencode\.json)$/i,
  /(^|\/)\.env(?:\.[^/]*)?$/i,
  /(^|\/)\.dev\.vars$/i,
  /(^|\/)wrangler\.(?:jsonc?|toml)$/i,
  /(^|\/)(?:database|db|supabase)\/(?:.*\/)?migrations?(?:\/|$)/i,
  /(^|\/)services\/neural\/db\/(?:.*\/)?migrations?(?:\/|$)/i,
  /(^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|uv\.lock|Cargo\.lock|Gemfile\.lock)$/i,
  /\.(?:pem|key|p12|pfx)$/i,
];

const SENSITIVE_READ_PATHS = [
  /(^|\/)\.env(?:\.[^/]*)?$/i,
  /(^|\/)\.dev\.vars$/i,
  /(^|\/)\.(?:npmrc|pypirc|netrc)$/i,
  /(^|\/)\.(?:ssh|aws)(?:\/|$)/i,
  /(^|\/)(?:secrets?|credentials?)(?:\/|$)/i,
  /(^|\/)(?:id_rsa|id_ed25519|id_ecdsa)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx)$/i,
];

// Read tools need a separate content boundary; a prompt instruction is not
// sufficient to keep secrets out of model context.
const BLOCKED_COMMANDS = [
  { matches: /\bgit\b[\s\S]*\bpush\b/i, requiresForceFlag: true, reason: 'Force-push is prohibited because it can overwrite remote branch history.' },
  { matches: /\bgit\b[\s\S]*\breset\b/i, reason: 'Git reset is prohibited because it can discard or rewrite work.' },
  { matches: /\bgit\b[\s\S]*\bclean\b/i, reason: 'Git clean is prohibited because it can delete untracked work.' },
  { matches: /\bgh\s+pr\s+merge\b/i, reason: 'Pull-request merging remains a human-controlled action.' },
  { matches: /\bgh\s+(?:secret|variable)\s+(?:set|delete|remove)\b/i, reason: 'Repository secret and variable changes require owner administration.' },
  { matches: /\b(?:wrangler|npx\s+wrangler)\s+deploy\b/i, reason: 'Production or preview deployment must use the reviewed release workflow.' },
  { matches: /\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish)\b/i, reason: 'Package publication is outside autonomous coding authority.' },
  { matches: /\bterraform\s+(?:apply|destroy)\b/i, reason: 'Infrastructure mutation is outside autonomous coding authority.' },
  { matches: /\b(?:railway\s+up|fly\s+deploy|docker\s+push)\b/i, reason: 'Infrastructure deployment and image publication require a separate release approval.' },
];

// Shell is not a sandbox. Only vetted single-command inspections and local
// verification commands may run without a separate human-controlled path.
// In particular, never allow shell redirection, pipelines, command substitution,
// inline interpreters or arbitrary scripts to bypass protected file-edit tools.
const SAFE_BASH_COMMANDS = [
  // Fetch only the public upstream's main; no checkout, merge, rebase or push.
  /^git fetch --no-tags --no-recurse-submodules https:\/\/github\.com\/GLORIFIER7\/GLORIFIER\.git refs\/heads\/main$/,
  // Use a prepopulated cache; lifecycle scripts, audit and funding calls stay off.
  /^npm ci --offline --ignore-scripts --no-audit --no-fund$/,
  /^pwd$/,
  /^git status(?: --short)?$/,
  // Metadata only: do not print patches, commit bodies, or arbitrary trees.
  /^git diff --(?:stat|name-only)$/,
  /^git log --oneline(?: -[1-9][0-9]?)?$/,
  /^ls$/,
  /^git rev-parse (?:--show-toplevel|--abbrev-ref HEAD)$/,
  /^git ls-files$/,
  /^npm run (?:lint|build|typecheck|test(?::[A-Za-z0-9_-]+)?|check(?::[A-Za-z0-9_-]+)?|validate(?::[A-Za-z0-9_-]+)?|verify(?::[A-Za-z0-9_-]+)?)$/,
  /^node --test(?: [A-Za-z0-9_./@-]+)+$/,
  /^node --import tsx\/esm --test(?: [A-Za-z0-9_./@-]+)+$/,
  /^tsx [A-Za-z0-9_./@-]+\.test\.ts$/,
  /^uv run --locked pytest(?: [A-Za-z0-9_./@-]+)*$/,
  /^pytest(?: [A-Za-z0-9_./@-]+)*$/,
  /^go test(?: [A-Za-z0-9_./@-]+)*$/,
  /^cargo test(?: [A-Za-z0-9_./@-]+)*$/,
  /^npx --no-install tsc --noEmit$/,
];

// Match only the final filename, with bounded scans rather than greedy regex
// backtracking. Preserve the legacy policy's case-insensitive basename suffix
// contract: a sensitive marker must be followed by a dot or end-of-filename.
const SENSITIVE_FILENAME_MARKERS = [
  'credential', 'privatekey', 'private-key', 'private_key',
  'serviceaccount', 'service-account', 'service_account',
];

function isSensitiveCredentialFilename(relativePath) {
  const filename = relativePath.slice(relativePath.lastIndexOf('/') + 1).toLowerCase();
  return SENSITIVE_FILENAME_MARKERS.some((marker) => {
    let position = filename.indexOf(marker);
    while (position !== -1) {
      const next = filename[position + marker.length];
      if (next === undefined || next === '.') return true;
      position = filename.indexOf(marker, position + 1);
    }
    return false;
  });
}

function isShortForceFlagPresent(command) {
  return command.split(/\s+/).some((token) => {
    if (!token.startsWith('-') || token.startsWith('--')) return false;
    const letters = token.slice(1).toLowerCase();
    if (!letters.includes('f')) return false;
    for (const letter of letters) {
      if (letter < 'a' || letter > 'z') return false;
    }
    return true;
  });
}

function isForceFlagPresent(command) {
  return /--force(?:-with-lease|-if-includes)?(?:=|\b)/i.test(command)
    || isShortForceFlagPresent(command);
}

function deny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function normalizeTarget(rawPath, cwd) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
    return { error: 'A valid target path is required for file writes.' };
  }
  const candidate = rawPath.trim().replaceAll('\\', '/');
  if (candidate.startsWith('//') || (/^[a-z]:\//i.test(candidate) && process.platform !== 'win32')) {
    return { error: 'This absolute path format cannot be safely resolved inside the checked-out repository.' };
  }
  const root = path.resolve(cwd);
  const absolute = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(root, candidate);
  const relative = path.relative(root, absolute).replaceAll('\\', '/');
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    return { error: 'Writes must remain inside the checked-out repository.' };
  }
  return { relative: relative === '' ? '.' : relative };
}

// No flags, stdin, symlinks, path escapes, or credential/metadata paths in
// the shell file-reader and checksum lanes.
function inspectBashFile(command, cwd) {
  const pattern = '[A-Za-z0-9_][A-Za-z0-9_./@-]*';
  const match = new RegExp('^(sha256sum --|cat|node --check|rg --no-config --fixed-strings -- [A-Za-z0-9_][A-Za-z0-9_.-]{0,79}) (' + pattern + ')$').exec(command);
  if (!match) return false;
  const [, mode, supplied] = match;
  if (mode === 'node --check' && !/\.(?:[cm]?js)$/i.test(supplied)) return false;
  if (supplied.split('/').some((part) => !part || part === '.' || part === '..')) return false;
  const target = normalizeTarget(supplied, cwd);
  if (target.error || isSensitiveCredentialFilename(target.relative) ||
      SENSITIVE_READ_PATHS.some((pattern) => pattern.test(target.relative)) ||
      target.relative.split('/').some((part) => /^\.(?:git|hg|svn)$/i.test(part))) return false;
  const manifestChecksum = mode === 'sha256sum --' && ['package.json', 'package-lock.json'].includes(target.relative);
  if (!manifestChecksum && PROTECTED_PATHS.some((pattern) => pattern.test(target.relative))) return false;
  try {
    const root = realpathSync(cwd);
    const expected = path.join(root, target.relative);
    const actual = realpathSync(expected);
    if (actual !== expected) return false;
    const file = statSync(actual);
    return file.isFile() && file.nlink === 1;
  } catch {
    return false;
  }
}

export function decidePreToolUse(event) {
  if (!event || typeof event !== 'object') return deny('Invalid Claude Code hook input; refusing the tool call.');
  const toolName = event.tool_name;
  const toolInput = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};
  const cwd = typeof event.cwd === 'string' && event.cwd.trim() ? event.cwd : process.cwd();

  if (toolName === 'Read') {
    const target = normalizeTarget(toolInput.file_path ?? toolInput.path, cwd);
    if (target.error) return deny(target.error);
    if ((isSensitiveCredentialFilename(target.relative) || SENSITIVE_READ_PATHS.some((pattern) => pattern.test(target.relative)))) {
      return deny('Direct reads of credential and secret files are prohibited: ' + target.relative);
    }
    return null;
  }

  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultilineEdit' || toolName === 'MultiEdit' || toolName === 'NotebookEdit') {
    const target = normalizeTarget(toolInput.file_path ?? toolInput.path, cwd);
    if (target.error) return deny(target.error);
    if ((isSensitiveCredentialFilename(target.relative) || PROTECTED_PATHS.some((pattern) => pattern.test(target.relative)))) {
      return deny('This path is protected and requires a separately reviewed owner change: ' + target.relative);
    }
    return null;
  }

  if (toolName === 'Bash') {
    const command = toolInput.command;
    if (typeof command !== 'string' || !command.trim()) {
      return deny('A shell command is required; refusing an uninspectable tool call.');
    }
    const blocked = BLOCKED_COMMANDS.find((entry) =>
      entry.matches.test(command) && (!entry.requiresForceFlag || isForceFlagPresent(command)),
    );
    if (blocked) return deny(blocked.reason);
    if (!SAFE_BASH_COMMANDS.some((pattern) => pattern.test(command.trim())) && !inspectBashFile(command.trim(), cwd)) {
      return deny('This command is outside the approved inspection, validation, or synchronization forms. Prepare protected changes for owner-controlled review; do not retry through another tool.');
    }
    return null;
  }

  return null;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify(deny('Invalid hook JSON; refusing the tool call.')) + '\n');
    return;
  }
  const decision = decidePreToolUse(event);
  if (decision) process.stdout.write(JSON.stringify(decision) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
