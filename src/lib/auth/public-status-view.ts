const WITHHELD = 'Details withheld from this public status; an authorized run returns them.';

// Stages are fixed application labels, never arbitrary upstream/configured source IDs.
const PUBLIC_STAGES = new Set([
  'integration-control', 'provider-discovery', 'authentication-verification',
  'global-verification', 'agent-miner-observation', 'internet-discovery-world-graph',
  'model-network-discovery', 'ai-web-network-index', 'reinvestment-plan',
  'autopilot-mission-recovery', 'autopilot-governed-orchestration', 'autopilot-observation-intake',
  'github-issues', 'github-bounties', 'github-ai-safety', 'github-accessibility',
  'huggingface-models', 'huggingface-datasets',
]);
const PUBLIC_REASON_CODES = new Set(['rate_limited', 'not_configured', 'unconfigured', 'unavailable', 'offline',
  'timeout', 'disabled', 'unauthorized', 'forbidden', 'quota_exceeded',
  'invalid_or_expired_api_key', 'api_key_forbidden_or_access_denied', 'quota_or_billing_limit',
  'quota_exhausted', 'provider_service_error', 'invalid_model_list_response']);

/** Preserve only an explicitly public stage label, never an arbitrary prefix. */
const stageOf = (entry: unknown): string => {
  if (typeof entry !== 'string') return WITHHELD;
  const end = entry.indexOf(': ');
  const stage = end === -1 ? '' : entry.slice(0, end);
  return PUBLIC_STAGES.has(stage) ? stage : WITHHELD;
};

/**
 * JSON copy of a status snapshot for the reads that anyone can make. Raw error text can name
 * internal hosts, database users or the server's own address, so this keeps that something failed
 * and which stage it was, and withholds the text. An endpoint can be a private server of the owner,
 * so its address is left out, and the reason for its state stays only if it is a code. The snapshot
 * itself is not changed.
 */
export function publicStatusView<T>(snapshot: T): T {
  return JSON.parse(JSON.stringify(snapshot, function (this: Record<string, unknown>, key, value: unknown) {
    if (key === 'stack' || key === 'stackTrace' || key === 'stack_trace') return undefined;
    if ((key === 'error' || key === 'lastError') && value != null) return WITHHELD;
    if ((key === 'errors' || key === 'lastErrors') && Array.isArray(value)) return value.map(stageOf);
    if (typeof this.endpoint === 'string') {
      if (key === 'endpoint') return undefined;
      if (key === 'reason' && typeof value === 'string' && !PUBLIC_REASON_CODES.has(value)) return WITHHELD;
    }
    return value;
  })) as T;
}
