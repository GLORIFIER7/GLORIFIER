export const LINUX_HOST_AGENT_ACTIONS = ['host.info', 'memory.info', 'disk.info'] as const;
export type LinuxHostAgentAction = (typeof LINUX_HOST_AGENT_ACTIONS)[number];

export type LinuxHostHeartbeat = {
  agentVersion: string;
  hostname: string;
  distribution: string;
  kernelRelease: string;
  architecture: string;
  pythonVersion: string;
};

export type LinuxHostTaskResult = {
  status: 'succeeded' | 'failed';
  result?: Record<string, unknown>;
  errorCode?: 'unsupported_action' | 'probe_failed';
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const boundedString = (value: unknown, maxLength: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maxLength &&
  !/[\u0000-\u001f\u007f]/.test(value);

export function isLinuxHostAgentAction(value: unknown): value is LinuxHostAgentAction {
  return typeof value === 'string' &&
    (LINUX_HOST_AGENT_ACTIONS as readonly string[]).includes(value);
}

export function isValidLinuxHostAgentToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function parseLinuxHostAgentBearerToken(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer (.+)$/.exec(header.trim());
  return match && isValidLinuxHostAgentToken(match[1]) ? match[1] : null;
}

export function validateLinuxHostEnrollment(input: unknown): {
  displayName: string;
  architecture: string;
} {
  if (!isRecord(input)) throw new Error('Enrollment body must be a JSON object');
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  const architecture = typeof input.architecture === 'string' ? input.architecture.trim() : '';
  if (!boundedString(displayName, 80)) throw new Error('displayName must be 1-80 printable characters');
  if (!/^[A-Za-z0-9_ -]{1,32}$/.test(architecture)) throw new Error('architecture is invalid');
  return { displayName, architecture };
}

/**
 * Stable JSON encoding for result receipts. Object keys are sorted recursively;
 * array order and scalar values are preserved. The SHA-256 digest is over this
 * canonical representation, not PostgreSQL's JSONB textual formatting.
 */
export function canonicalizeLinuxHostAgentJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('JSON numbers must be safe integers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalizeLinuxHostAgentJson(item)).join(',') + ']';
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    return '{' + keys.map((key) =>
      JSON.stringify(key) + ':' + canonicalizeLinuxHostAgentJson(value[key])
    ).join(',') + '}';
  }
  throw new Error('Value is not representable as JSON');
}

export function normalizeLinuxHostHeartbeat(input: unknown): LinuxHostHeartbeat {
  if (!isRecord(input)) throw new Error('Heartbeat body must be a JSON object');
  const fields: Array<[keyof LinuxHostHeartbeat, number]> = [
    ['agentVersion', 32],
    ['hostname', 128],
    ['distribution', 80],
    ['kernelRelease', 128],
    ['architecture', 32],
    ['pythonVersion', 32],
  ];
  const normalized: Record<string, string> = {};
  for (const [key, maxLength] of fields) {
    const value = typeof input[key] === 'string' ? input[key].trim() : '';
    if (!boundedString(value, maxLength)) throw new Error('Heartbeat field is missing or invalid: ' + key);
    normalized[key] = value;
  }
  if (!/^[A-Za-z0-9._+-]+$/.test(normalized.agentVersion)) throw new Error('agentVersion is invalid');
  if (!/^[A-Za-z0-9._-]+$/.test(normalized.hostname)) throw new Error('hostname is invalid');
  // "Pop!_OS 22.04 LTS" is a real PRETTY_NAME, and "3.14.0a2+" a real python_version().
  if (!/^[A-Za-z0-9._+! /()'-]+$/.test(normalized.distribution)) throw new Error('distribution is invalid');
  if (!/^[A-Za-z0-9._+~-]+$/.test(normalized.kernelRelease)) throw new Error('kernelRelease is invalid');
  if (!/^[A-Za-z0-9_]+$/.test(normalized.architecture)) throw new Error('architecture is invalid');
  if (!/^[0-9]+(?:\.[0-9]+){1,2}(?:[A-Za-z][A-Za-z0-9.]*)?\+?$/.test(normalized.pythonVersion)) throw new Error('pythonVersion is invalid');
  return normalized as LinuxHostHeartbeat;
}

// A lease authorizes a particular diagnostic, not arbitrary JSON. Validate the
// exact result schema before storing a success receipt, and reject extra fields
// rather than persisting opaque data from a compromised or broken agent.
function exactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function rejectUnhandledDiagnostic(_action: never): never {
  throw new Error('Unhandled Linux host diagnostic action');
}

function normalizeLinuxHostDiagnosticResult(action: LinuxHostAgentAction, result: Record<string, unknown>): Record<string, unknown> {
  const invalid = () => new Error(`Invalid ${action} diagnostic result`);
  switch (action) {
    case 'host.info': {
      const fields = ['agentVersion', 'hostname', 'distribution', 'kernelRelease', 'architecture', 'pythonVersion'] as const;
      if (!exactFields(result, fields)) throw invalid();
      // Don't silently change the values before hashing; valid agent output is
      // already canonical at this boundary and must match the heartbeat schema.
      let host: LinuxHostHeartbeat;
      try { host = normalizeLinuxHostHeartbeat(result); } catch { throw invalid(); }
      if (!fields.every(field => host[field] === result[field])) throw invalid();
      return host;
    }
    case 'memory.info': {
      if (!exactFields(result, ['totalKb', 'availableKb', 'usedKb'])) throw invalid();
      const { totalKb, availableKb, usedKb } = result;
      if (!nonnegativeInteger(totalKb) || totalKb === 0 || !nonnegativeInteger(availableKb)
        || !nonnegativeInteger(usedKb) || availableKb > totalKb || usedKb !== totalKb - availableKb) throw invalid();
      return { totalKb, availableKb, usedKb };
    }
    case 'disk.info': {
      if (!exactFields(result, ['mount', 'totalBytes', 'usedBytes', 'freeBytes'])) throw invalid();
      const { mount, totalBytes, usedBytes, freeBytes } = result;
      // Free space available to an unprivileged user can omit reserved blocks.
      if (mount !== '/' || !nonnegativeInteger(totalBytes) || totalBytes === 0 || !nonnegativeInteger(usedBytes)
        || !nonnegativeInteger(freeBytes) || freeBytes > totalBytes || usedBytes > totalBytes - freeBytes) throw invalid();
      return { mount, totalBytes, usedBytes, freeBytes };
    }
  }
  // Adding an action to the union without a schema must fail compilation;
  // runtime drift must also fail closed rather than hash undefined as {}.
  return rejectUnhandledDiagnostic(action);
}

export function normalizeLinuxHostTaskResult(action: LinuxHostAgentAction, input: unknown): LinuxHostTaskResult {
  if (!isLinuxHostAgentAction(action)) throw new Error('Unsupported Linux host-agent action');
  if (!isRecord(input)) throw new Error('Task result must be a JSON object');
  if (input.status !== 'succeeded' && input.status !== 'failed') {
    throw new Error('Task status must be succeeded or failed');
  }
  if (input.status === 'succeeded') {
    if (!isRecord(input.result)) throw new Error('Successful task result must be a JSON object');
    return { status: 'succeeded', result: normalizeLinuxHostDiagnosticResult(action, input.result) };
  }
  const errorCode = input.errorCode;
  if (Object.hasOwn(input, 'result') || (errorCode !== 'unsupported_action' && errorCode !== 'probe_failed')) {
    throw new Error('Failed task result has an unsupported errorCode or result payload');
  }
  return { status: 'failed', errorCode };
}

export function isSafeLinuxHostRuntimeId(value: unknown): value is string {
  return typeof value === 'string' && /^linux-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function isSafeLinuxHostTaskId(value: unknown): value is string {
  return typeof value === 'string' && /^linux-task-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}
