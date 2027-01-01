export type PolicyDecision = 'allow' | 'deny' | 'require_approval';
export interface PolicyContext {
  actorType: 'human' | 'agent' | 'system'; action: string;
  risk: 'low' | 'medium' | 'high' | 'critical'; hasEvidence?: boolean;
  evidenceVerified?: boolean; externallyIrreversible?: boolean;
  estimatedRevenue?: boolean; verifiedRevenue?: boolean;
}
export interface PolicyResult { decision: PolicyDecision; reasons: string[]; }
const ACTOR_TYPES: ReadonlySet<string> = new Set(['human', 'agent', 'system']);
const RISK_LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'critical']);

const plainPolicyObject = (input: unknown): input is object => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const prototype = Object.getPrototypeOf(input);
  return prototype === null || prototype === Object.prototype;
};

/** Authorization inputs are plain data. Never read approval or evidence from
 * a prototype or execute an accessor while evaluating a decision. */
export function policyData<T extends object>(input: T): T | null {
  try {
    if (!plainPolicyObject(input)) return null;
    const snapshot = Object.create(null);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(input))) {
      if (!Object.hasOwn(descriptor, 'value')) return null;
      snapshot[key] = descriptor.value;
    }
    return snapshot;
  } catch {
    return null;
  }
}

const validOptionalFlags = (flags: unknown[]): boolean =>
  flags.every(flag => flag === undefined || typeof flag === 'boolean');

const validateEvidenceFlags = (ctx: PolicyContext): string | null => {
  if (!validOptionalFlags([ctx.hasEvidence, ctx.evidenceVerified, ctx.externallyIrreversible,
    ctx.estimatedRevenue, ctx.verifiedRevenue])) return 'invalid policy evidence or action flag';
  if (ctx.estimatedRevenue && ctx.verifiedRevenue) return 'estimated value cannot be treated as verified revenue';
  if (ctx.evidenceVerified && ctx.hasEvidence === false) return 'verified evidence cannot be absent';
  return null;
};

const validateContextIdentity = (ctx: PolicyContext): string | null => {
  // Callers (including HTTP request bodies) can send values outside the declared types.
  // An unrecognised actor or risk level must never fall through to 'allow'.
  if (!ACTOR_TYPES.has(ctx.actorType)) return 'unrecognised actor type';
  if (!RISK_LEVELS.has(ctx.risk)) return 'unrecognised risk level';
  if (typeof ctx.action !== 'string' || !ctx.action.trim()) return 'action is required';
  if (ctx.verifiedRevenue && !ctx.evidenceVerified) return 'verified revenue requires verified evidence';
  return null;
};

const approvalReason = (ctx: PolicyContext): string | null => {
  if (ctx.externallyIrreversible) return 'irreversible external actions require explicit authorization';
  if (ctx.risk === 'high' || ctx.risk === 'critical') return 'high-impact actions require explicit human authorization';
  if (ctx.action.toLowerCase().includes('payment') && !ctx.evidenceVerified) return 'payment actions require qualifying external evidence';
  return null;
};

export function evaluateGeasPolicy(input: PolicyContext): PolicyResult {
  const ctx = policyData(input);
  if (!ctx) return { decision: 'deny', reasons: ['invalid policy context'] };
  const invalid = validateEvidenceFlags(ctx) ?? validateContextIdentity(ctx);
  if (invalid) return { decision: 'deny', reasons: [invalid] };

  const reasons: string[] = [];
  if (ctx.estimatedRevenue && !ctx.verifiedRevenue) reasons.push('estimated value cannot be treated as verified revenue');
  const required = approvalReason(ctx);
  if (required) {
    reasons.push(required);
    return { decision: 'require_approval', reasons };
  }
  return { decision: 'allow', reasons: reasons.length ? reasons : ['policy requirements satisfied'] };
}

export function getGeasPolicy() {
  return { version: 'GEAS-3.1', principles: [
    'human authority remains final','provider-neutral execution','estimated value is never verified revenue',
    'agent actions require scoped identity and authorization','high-impact actions require explicit human authorization','irreversible external actions require approval',
    'unavailable providers produce truthful unavailable states','evidence must precede verification'
  ]};
}

/**
 * Untrusted preview input can describe an action but cannot attest evidence,
 * establish identity or grant approval. The preview never authorizes execution.
 */
export function evaluateGeasPolicyPreview(input: unknown): PolicyResult & { executionAuthorized: false } {
  try {
    return previewPolicyData(input);
  } catch {
    return {decision: 'deny', reasons: ['invalid policy preview input'], executionAuthorized: false};
  }
}

function previewPolicyData(input: unknown): PolicyResult & { executionAuthorized: false } {
  const deny = (reason: string) => ({
    decision: 'deny' as const, reasons: [reason], executionAuthorized: false as const,
  });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return deny('invalid policy preview input');
  const data = input as Record<string, unknown>;
  const own = (key: string): unknown => Object.getOwnPropertyDescriptor(data, key)?.value;
  const actorType = own('actorType'), risk = own('risk'), action = own('action');
  const externallyIrreversible = own('externallyIrreversible');
  const estimatedRevenue = own('estimatedRevenue'), verifiedRevenue = own('verifiedRevenue');
  if (typeof actorType !== 'string' || !ACTOR_TYPES.has(actorType)) return deny('unrecognised actor type');
  if (typeof risk !== 'string' || !RISK_LEVELS.has(risk)) return deny('unrecognised risk level');
  if (typeof action !== 'string' || !action.trim()) return deny('action is required');
  if (!validOptionalFlags([own('hasEvidence'), own('evidenceVerified'), externallyIrreversible,
    estimatedRevenue, verifiedRevenue])) return deny('invalid policy evidence or action flag');

  return {
    ...evaluateGeasPolicy({
      actorType: actorType as PolicyContext['actorType'],
      risk: risk as PolicyContext['risk'],
      action,
      externallyIrreversible: externallyIrreversible === true,
      estimatedRevenue: estimatedRevenue === true,
      verifiedRevenue: verifiedRevenue === true,
      // Only the separate trusted evaluation pipeline can verify evidence.
      hasEvidence: false,
      evidenceVerified: false,
    }),
    executionAuthorized: false,
  };
}
