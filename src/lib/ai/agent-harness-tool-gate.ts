import { createHash } from 'node:crypto';

/**
 * GLORIFIER governed tool-call gate (agent harness execution boundary).
 *
 * Adapts tool-call patterns documented by microsoft/copilot-sdk (MIT) at revision
 * 99cddbb6ef74016031e1538d02693e02de0441ac: an explicit per-session tool catalog
 * ("empty" mode, no ambient tools), pre/post tool hooks, per-principal session state
 * and structured lifecycle events. No upstream source is copied or imported. Unlike
 * upstream, where a hook that returns nothing allows the call, every decision here is
 * deny-by-default: a call runs only when the catalog, the session owner, a trusted GEAS
 * grant bound to principal + mission + tool + target, the zero-cost quota and every hook
 * agree. The grant and session owner are re-read immediately before each attempt.
 *
 * Authority stays outside this module and outside agent control: grants, session owners,
 * quota and the replay ledger are supplied by the caller's trusted stores. The gate has
 * no network access of its own and never authorizes publication, merge, deployment,
 * spending or live inference. Tool handlers are the only side effects it invokes.
 * See docs/architecture/geas-copilot-sdk-pattern-gap-matrix.md.
 */

export type GovernedToolRisk = 'low' | 'medium' | 'high' | 'irreversible';

export interface GovernedToolContext {
  readonly signal: AbortSignal;
  readonly callId: string;
  readonly sessionId: string;
  readonly missionId: string;
  readonly principal: string;
  readonly target: string;
  readonly attempt: number;
  /** State visible only to this principal's session in this gate instance. */
  readonly sessionState: Map<string, unknown>;
}

export interface GovernedToolDefinition<A = unknown, R = unknown> {
  readonly name: string;
  readonly capability: string;
  /** Catalog-owned risk. Callers cannot lower it. */
  readonly risk: GovernedToolRisk;
  /** Zero-budget default: any other value is rejected when the gate is created. */
  readonly costMicrousd: number;
  readonly timeoutMs: number;
  /** 1 to 3. More than 1 is allowed only for idempotent tools. */
  readonly maxAttempts: number;
  readonly idempotent: boolean;
  validateTarget(target: string): boolean;
  validateArgs(args: unknown): args is A;
  handler(args: A, context: GovernedToolContext): Promise<R>;
}

export interface GovernedToolCall {
  readonly callId: string;
  readonly principal: string;
  readonly sessionId: string;
  readonly missionId: string;
  readonly tool: string;
  readonly target: string;
  readonly args: unknown;
}

/** A grant from a trusted, authenticated GEAS authorization store. Agent input is never a grant. */
export interface GovernedToolGrant {
  readonly grantId: string;
  readonly principal: string;
  readonly missionId: string;
  readonly tool: string;
  readonly target: string;
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly evidence: string;
  readonly zeroCost: boolean;
  readonly humanApproved: boolean;
}

export interface GovernedToolHookInput {
  readonly callId: string;
  readonly sessionId: string;
  readonly missionId: string;
  readonly principal: string;
  readonly tool: string;
  readonly target: string;
  readonly risk: GovernedToolRisk;
  /** A private copy. Hooks cannot change the arguments the handler receives. */
  readonly args: unknown;
}

export type GovernedPreToolHook = (input: GovernedToolHookInput, signal?: AbortSignal) =>
  Promise<{ decision: 'deny'; reason: string } | null | undefined> | { decision: 'deny'; reason: string } | null | undefined;
export type GovernedPostToolHook = (input: GovernedToolHookInput & { result: unknown }, signal?: AbortSignal) =>
  Promise<{ result: unknown } | null | undefined> | { result: unknown } | null | undefined;

export type GovernedToolEventType =
  | 'tool.requested' | 'tool.denied' | 'tool.attempt.started'
  | 'tool.completed' | 'tool.failed' | 'tool.timed-out' | 'tool.cancelled';

export interface GovernedToolEvent {
  readonly type: GovernedToolEventType;
  readonly at: string;
  readonly callId: string;
  readonly sessionId: string;
  readonly missionId: string;
  readonly principal: string;
  readonly tool: string;
  readonly target: string;
  readonly grantId: string | null;
  readonly attempt: number;
  readonly reason: string | null;
}

export type GovernedToolStatus = 'denied' | 'completed' | 'failed' | 'timed-out' | 'cancelled';

export interface GovernedToolReceipt {
  readonly receiptVersion: 'glorifier.tool-call-receipt/v1';
  readonly callId: string;
  readonly sessionId: string;
  readonly missionId: string;
  readonly principal: string;
  readonly tool: string;
  readonly target: string;
  readonly grantId: string | null;
  readonly status: GovernedToolStatus;
  readonly reason: string;
  readonly attempts: number;
  /** SHA-256 of canonical JSON. Raw arguments and results never enter receipts or events. */
  readonly argsSha256: string | null;
  readonly resultSha256: string | null;
  readonly resultWithheld: boolean;
  readonly reconciliationRequired: boolean;
  readonly costMicrousd: 0;
  readonly requestedAt: string;
  readonly finishedAt: string;
  readonly receiptSha256: string;
}

export interface GovernedToolOutcome {
  readonly status: GovernedToolStatus;
  readonly reason: string;
  readonly result?: unknown;
  readonly receipt: GovernedToolReceipt;
}

export interface GovernedToolGateDependencies {
  readonly catalog: readonly GovernedToolDefinition<any, any>[];
  /** Store signals are local to one operation. Cancellation never proves a write was rolled back. */
  resolveGrant(call: GovernedToolCall, signal?: AbortSignal): Promise<GovernedToolGrant | null>;
  resolveSessionPrincipal(sessionId: string, signal?: AbortSignal): Promise<string | null>;
  /** Must return true at most once per callId, across processes, for the lifetime of the ledger. */
  claimCall(callId: string, signal?: AbortSignal): Promise<boolean>;
  consumeQuota(input: { principal: string; missionId: string; tool: string }, signal?: AbortSignal): Promise<boolean>;
  now?: () => number;
  /** Deadline for each call to a trusted store (ledger, owner, grant, quota). Default 10 s, at most 120 s. */
  storeTimeoutMs?: number;
  preToolUse?: readonly GovernedPreToolHook[];
  postToolUse?: readonly GovernedPostToolHook[];
  onEvent?: (event: GovernedToolEvent) => void;
}

const RISKS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'irreversible']);
const CALL_KEYS = ['callId', 'principal', 'sessionId', 'missionId', 'tool', 'target', 'args'];
const MAX_TIMEOUT_MS = 120_000;
// Bounds checked before arguments are cloned or hashed, so one request cannot stall the event loop.
const MAX_ARG_DEPTH = 32;
const MAX_ARG_NODES = 10_000;
const MAX_ARG_STRING_UNITS = 1_048_576;
const CANCELLED = 'cancelled';

type ArgumentShape = 'ok' | 'too-large' | 'invalid-shape';

/** Walks own data properties only: getters and setters are never invoked, and any throw (for example from a proxy) fails closed. */
function inspectArguments(root: unknown): ArgumentShape {
  try {
    const stack: Array<[unknown, number]> = [[root, 0]];
    let nodes = 0;
    let stringUnits = 0;
    while (stack.length > 0) {
      const [value, depth] = stack.pop() as [unknown, number];
      nodes += 1;
      if (nodes > MAX_ARG_NODES || depth > MAX_ARG_DEPTH) return 'too-large';
      if (typeof value === 'string') {
        stringUnits += value.length;
        if (stringUnits > MAX_ARG_STRING_UNITS) return 'too-large';
        continue;
      }
      if (value === null || typeof value !== 'object') {
        if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return 'invalid-shape';
        continue;
      }
      const isArray = Array.isArray(value);
      const prototype = Object.getPrototypeOf(value);
      if (!isArray && prototype !== Object.prototype && prototype !== null) return 'invalid-shape';
      const keys = Reflect.ownKeys(value);
      if (isArray) {
        const length = (value as unknown[]).length;
        // Every slot counts toward the node budget, and arrays must be dense with index keys only,
        // so the digest covers exactly what the handler receives.
        if (nodes + stack.length + length > MAX_ARG_NODES) return 'too-large';
        if (keys.length !== length + 1) return 'invalid-shape';
      }
      for (const key of keys) {
        if (typeof key === 'symbol') return 'invalid-shape';
        if (isArray && key === 'length') continue;
        if (isArray && !(/^(?:0|[1-9]\d*)$/.test(key) && Number(key) < (value as unknown[]).length)) return 'invalid-shape';
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) return 'invalid-shape';
        stringUnits += key.length;
        if (stringUnits > MAX_ARG_STRING_UNITS) return 'too-large';
        stack.push([descriptor.value, depth + 1]);
      }
    }
    return 'ok';
  } catch {
    return 'invalid-shape';
  }
}
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,239}$/.test(value);
const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/**
 * Reads an exact set of own data properties once, through descriptors, so no getter or proxy `get` trap
 * runs. Any other shape, or a proxy trap that throws, yields null instead of escaping.
 */
function readExact(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    if (Reflect.ownKeys(value).length !== keys.length) return null;
    const fields: Record<string, unknown> = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) return null;
      fields[key] = descriptor.value;
    }
    return fields;
  } catch {
    return null;
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number');
    return JSON.stringify(value);
  }
  // Mirrors JSON.stringify: undefined is null at the top level and in arrays, and omitted from objects.
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    // Only plain objects have a faithful JSON form; a Map, Date or class instance is not digested.
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError('non-plain object');
    const record = value as Record<string, unknown>;
    // Code-unit order, independent of locale, so digests are stable across hosts.
    // Each value is read once, so the digest describes one consistent view of the object.
    const entries = Object.keys(record).map((key) => [key, record[key]] as const)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  throw new TypeError(`unsupported value type: ${typeof value}`);
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function digestOrNull(value: unknown): string | null {
  try { return sha256(canonicalJson(value)); } catch { return null; }
}

function validateCatalog(catalog: readonly GovernedToolDefinition<any, any>[]): Map<string, GovernedToolDefinition<any, any>> {
  if (!Array.isArray(catalog) || catalog.length === 0) throw new Error('Tool catalog must list at least one tool explicitly.');
  const byName = new Map<string, GovernedToolDefinition<any, any>>();
  for (const tool of catalog) {
    if (!identifier(tool?.name) || byName.has(tool.name)) throw new Error(`Invalid or duplicate tool name: ${String(tool?.name)}`);
    if (!identifier(tool.capability)) throw new Error(`Tool ${tool.name} needs a capability.`);
    if (!RISKS.has(tool.risk)) throw new Error(`Tool ${tool.name} has an unrecognised risk.`);
    if (tool.costMicrousd !== 0) throw new Error(`Tool ${tool.name} is not zero-cost; spending is not authorized.`);
    if (!Number.isSafeInteger(tool.timeoutMs) || tool.timeoutMs < 1 || tool.timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(`Tool ${tool.name} needs a timeout between 1 and ${MAX_TIMEOUT_MS} ms.`);
    }
    if (typeof tool.idempotent !== 'boolean' || !Number.isSafeInteger(tool.maxAttempts) || tool.maxAttempts < 1 || tool.maxAttempts > 3 ||
        (tool.maxAttempts > 1 && !tool.idempotent)) {
      throw new Error(`Tool ${tool.name} may retry only when idempotent, and at most 3 attempts.`);
    }
    if (typeof tool.validateTarget !== 'function' || typeof tool.validateArgs !== 'function' || typeof tool.handler !== 'function') {
      throw new Error(`Tool ${tool.name} needs target and argument validators and a handler.`);
    }
    // Copy fields explicitly and bind methods, so class-based definitions keep their behaviour
    // and later changes to the caller's object cannot alter the catalog.
    byName.set(tool.name, Object.freeze({
      name: tool.name, capability: tool.capability, risk: tool.risk, costMicrousd: tool.costMicrousd,
      timeoutMs: tool.timeoutMs, maxAttempts: tool.maxAttempts, idempotent: tool.idempotent,
      validateTarget: tool.validateTarget.bind(tool), validateArgs: tool.validateArgs.bind(tool), handler: tool.handler.bind(tool),
    }) as GovernedToolDefinition<any, any>);
  }
  return byName;
}

function grantDenial(grant: GovernedToolGrant | null, call: GovernedToolCall, tool: GovernedToolDefinition<any, any>, nowMs: number): string | null {
  if (grant === null || grant === undefined) return 'no-authority';
  if (typeof grant !== 'object' || !identifier(grant.grantId)) return 'grant-invalid';
  if (grant.principal !== call.principal || grant.missionId !== call.missionId ||
      grant.tool !== call.tool || grant.target !== call.target) return 'grant-scope-mismatch';
  if (grant.revoked !== false) return 'grant-revoked';
  const expiry = typeof grant.expiresAt === 'string' && isoUtc.test(grant.expiresAt) ? Date.parse(grant.expiresAt) : Number.NaN;
  // Reject impossible dates such as 2026-02-30, which Date.parse silently rolls over.
  if (!Number.isFinite(expiry) || new Date(expiry).toISOString().slice(0, 19) !== grant.expiresAt.slice(0, 19) || expiry <= nowMs) return 'grant-expired';
  if (grant.evidence !== 'VERIFIED' || grant.zeroCost !== true) return 'grant-unverified';
  if ((tool.risk === 'high' || tool.risk === 'irreversible') && grant.humanApproved !== true) return 'human-approval-required';
  return null;
}

class AttemptTimeout extends Error {}
class AttemptCancelled extends Error {}

// Give cooperative cleanup one short window. A stalled adapter cannot hold the gate forever.
// As with the main timer, this requires an event loop that can make progress.
const CLEANUP_GRACE_MS = 50;

async function withinDeadline<T>(
  work: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs: number,
  parent?: AbortSignal,
): Promise<T> {
  if (parent?.aborted) throw new AttemptCancelled();
  const child = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach = () => {};
  const stop = new Promise<never>((_, reject) => {
    const interrupt = (error: AttemptCancelled | AttemptTimeout) => {
      // Latch the cause before an adapter's abort listener can settle its work.
      reject(error);
      child.abort();
    };
    timer = setTimeout(() => interrupt(new AttemptTimeout()), timeoutMs);
    if (!parent) return;
    const onAbort = () => interrupt(new AttemptCancelled());
    parent.addEventListener('abort', onAbort, { once: true });
    detach = () => parent.removeEventListener('abort', onAbort);
  });
  const pending = Promise.resolve().then(() => {
    // An abort can arrive after scheduling but before the callback actually starts.
    if (parent?.aborted) throw new AttemptCancelled();
    return work(child.signal);
  });
  try {
    return await Promise.race([pending, stop]);
  } catch (error) {
    // Preserve the original outcome even if cleanup fails or returns a late success.
    child.abort();
    if (error instanceof AttemptCancelled || error instanceof AttemptTimeout) {
      clearTimeout(timer);
      await Promise.race([
        pending.then(() => {}, () => {}),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, CLEANUP_GRACE_MS); }),
      ]);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    detach();
  }
}

export function createGovernedToolGate(dependencies: GovernedToolGateDependencies) {
  const catalog = validateCatalog(dependencies.catalog);
  for (const name of ['resolveGrant', 'resolveSessionPrincipal', 'claimCall', 'consumeQuota'] as const) {
    if (typeof dependencies[name] !== 'function') throw new Error(`Governed tool gate requires ${name}.`);
  }
  const now = dependencies.now ?? Date.now;
  const storeTimeoutMs = dependencies.storeTimeoutMs ?? 10_000;
  if (!Number.isSafeInteger(storeTimeoutMs) || storeTimeoutMs < 1 || storeTimeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`storeTimeoutMs must be between 1 and ${MAX_TIMEOUT_MS} ms.`);
  }
  const preHooks = [...(dependencies.preToolUse ?? [])];
  const postHooks = [...(dependencies.postToolUse ?? [])];
  const sessionStates = new Map<string, Map<string, unknown>>();
  const stateKey = (principal: string, sessionId: string) => `${principal}\u0000${sessionId}`;

  function emit(event: GovernedToolEvent) {
    if (!dependencies.onEvent) return;
    try { dependencies.onEvent(Object.freeze(event)); } catch { /* observability never changes an outcome */ }
  }

  async function execute(callInput: GovernedToolCall, options: { signal?: AbortSignal } = {}): Promise<GovernedToolOutcome> {
    const parentSignal = options.signal;
    const requestedAt = new Date(now()).toISOString();
    const fields = readExact(callInput, CALL_KEYS);
    const raw = fields ?? {};
    const shapeOk = fields !== null;
    const callIdOk = shapeOk && identifier(raw.callId);
    const valid = shapeOk && ['callId', 'principal', 'sessionId', 'missionId', 'tool', 'target'].every((key) => identifier(raw[key]));
    const placeholder = 'invalid';
    // Arguments are attached only after the call id is claimed and they pass the size bounds.
    let call: GovernedToolCall = Object.freeze(valid ? {
      callId: raw.callId as string, principal: raw.principal as string, sessionId: raw.sessionId as string,
      missionId: raw.missionId as string, tool: raw.tool as string, target: raw.target as string, args: null,
    } : {
      callId: callIdOk ? raw.callId as string : placeholder, principal: placeholder, sessionId: placeholder,
      missionId: placeholder, tool: placeholder, target: placeholder, args: null,
    });
    let argsSha256: string | null = null;
    // The bounded snapshot is taken synchronously, before any await, so the arguments are fixed at the
    // moment of the call. Digesting waits until the call id is claimed.
    const argsShape: ArgumentShape = valid ? inspectArguments(raw.args) : 'invalid-shape';
    const argsBounded = argsShape === 'ok';
    let argsSnapshot: unknown = null;
    let snapshotOk = false;
    if (argsBounded) {
      try { argsSnapshot = structuredClone(raw.args); snapshotOk = true; } catch { snapshotOk = false; }
    }
    let grantId: string | null = null;
    let attempts = 0;
    let unresolvedStoreWrite = false;

    const eventBase = (type: GovernedToolEventType, reason: string | null, attempt = attempts): GovernedToolEvent => ({
      type, at: new Date(now()).toISOString(), callId: call.callId, sessionId: call.sessionId, missionId: call.missionId,
      principal: call.principal, tool: call.tool, target: call.target, grantId, attempt, reason,
    });

    const finish = (status: GovernedToolStatus, reason: string, extra: {
      result?: unknown; resultSha256?: string; resultWithheld?: boolean; reconciliationRequired?: boolean;
    } = {}): GovernedToolOutcome => {
      const hasResult = status === 'completed' && !extra.resultWithheld;
      const body = {
        receiptVersion: 'glorifier.tool-call-receipt/v1' as const,
        callId: call.callId, sessionId: call.sessionId, missionId: call.missionId, principal: call.principal,
        tool: call.tool, target: call.target, grantId, status, reason, attempts, argsSha256,
        resultSha256: hasResult ? extra.resultSha256 ?? null : null,
        resultWithheld: extra.resultWithheld === true,
        reconciliationRequired: unresolvedStoreWrite || extra.reconciliationRequired === true,
        costMicrousd: 0 as const,
        requestedAt, finishedAt: new Date(now()).toISOString(),
      };
      const receipt = Object.freeze({ ...body, receiptSha256: sha256(canonicalJson(body)) });
      const eventType: GovernedToolEventType = status === 'denied' ? 'tool.denied'
        : status === 'completed' ? 'tool.completed'
          : status === 'timed-out' ? 'tool.timed-out'
            : status === 'cancelled' ? 'tool.cancelled' : 'tool.failed';
      // A completed action may have its output withheld. Preserve the redacted
      // containment reason in the event instead of reporting an ordinary completion.
      emit(eventBase(eventType, status === 'completed' && hasResult ? null : reason));
      return Object.freeze(hasResult ? { status, reason, result: extra.result, receipt } : { status, reason, receipt });
    };
    const deny = (reason: string) => finish('denied', reason);

    const cancelled = (reason = 'cancelled-before-attempt', reconciliationRequired = false) =>
      finish('cancelled', reason, { reconciliationRequired });
    const store = <T>(work: (signal: AbortSignal) => Promise<T>) => withinDeadline(work, storeTimeoutMs, parentSignal);
    // Only ledger claims and quota reservations mutate storage. Arm the flag at dispatch,
    // then clear it only for a definitive reply that won the race. No late callback can clear it.
    const writeStore = async (work: (signal: AbortSignal) => Promise<boolean>) => {
      const accepted = await store((signal) => {
        unresolvedStoreWrite = true;
        return work(signal);
      });
      if (typeof accepted !== 'boolean') throw new Error('Invalid store acknowledgement.');
      unresolvedStoreWrite = false;
      return accepted;
    };

    if (!callIdOk) return deny('invalid-call');
    // Claim the call id before any other check so a denied, malformed or failed call can never be replayed.
    let claimed = false;
    try { claimed = await writeStore((signal) => dependencies.claimCall(call.callId, signal)); } catch (error) {
      return error instanceof AttemptCancelled ? cancelled() : deny('claim-failed');
    }
    if (!claimed) return deny('duplicate-call');
    if (!valid) return deny('invalid-call');
    if (argsShape === 'too-large') return deny('arguments-too-large');
    if (!argsBounded) return deny('invalid-arguments');
    // That one private snapshot is validated, digested and handed to hooks and the handler.
    if (snapshotOk) argsSha256 = digestOrNull(argsSnapshot);
    call = Object.freeze({ ...call, args: argsSnapshot });
    emit(eventBase('tool.requested', null));

    const tool = catalog.get(call.tool);
    if (!tool) return deny('unknown-tool');
    let targetOk = false;
    let argsOk = false;
    try { targetOk = tool.validateTarget(call.target) === true; } catch { targetOk = false; }
    if (!targetOk) return deny('target-not-allowed');
    try { argsOk = snapshotOk && tool.validateArgs(structuredClone(argsSnapshot)) === true; } catch { argsOk = false; }
    if (!argsOk || argsSha256 === null) return deny('invalid-arguments');

    const authorize = async (): Promise<string | null> => {
      let owner: string | null = null;
      try { owner = await store((signal) => dependencies.resolveSessionPrincipal(call.sessionId, signal)); } catch (error) {
        return error instanceof AttemptCancelled ? CANCELLED : 'session-lookup-failed';
      }
      if (owner === null || owner === undefined) return 'unknown-session';
      if (owner !== call.principal) return 'principal-mismatch';
      let grant: GovernedToolGrant | null = null;
      try { grant = await store((signal) => dependencies.resolveGrant(call, signal)); } catch (error) {
        return error instanceof AttemptCancelled ? CANCELLED : 'grant-lookup-failed';
      }
      const denial = grantDenial(grant, call, tool, now());
      if (denial) return denial;
      const resolvedId = (grant as GovernedToolGrant).grantId;
      // Every attempt runs under the grant admitted first; a replaced grant needs a new call.
      if (grantId !== null && resolvedId !== grantId) return 'grant-changed';
      grantId = resolvedId;
      return null;
    };

    const initialDenial = await authorize();
    if (initialDenial === CANCELLED) return cancelled();
    if (initialDenial) return deny(initialDenial);

    const hookInput = (): GovernedToolHookInput => Object.freeze({
      callId: call.callId, sessionId: call.sessionId, missionId: call.missionId, principal: call.principal,
      tool: call.tool, target: call.target, risk: tool.risk, args: structuredClone(call.args),
    });
    for (const hook of preHooks) {
      let verdict: Awaited<ReturnType<GovernedPreToolHook>>;
      try {
        verdict = await withinDeadline((signal) => hook(hookInput(), signal), tool.timeoutMs, parentSignal);
      } catch (error) {
        if (error instanceof AttemptCancelled) return finish('cancelled', 'cancelled-before-attempt');
        return deny(error instanceof AttemptTimeout ? 'pre-hook-timeout' : 'pre-hook-error');
      }
      if (verdict !== null && verdict !== undefined) {
        // The only non-abstaining verdict is an explicit denial. A malformed
        // response is not an authorization; never read hook-provided accessors.
        const decision = readExact(verdict, ['decision', 'reason']);
        if (!decision || decision.decision !== 'deny' || typeof decision.reason !== 'string') {
          return deny('pre-hook-invalid');
        }
        return deny('hook-denied');
      }
    }

    const key = stateKey(call.principal, call.sessionId);
    let sessionState = sessionStates.get(key);
    if (!sessionState) { sessionState = new Map(); sessionStates.set(key, sessionState); }

    while (attempts < tool.maxAttempts) {
      const afterAttempt = attempts > 0 && !tool.idempotent;
      if (parentSignal?.aborted) return finish('cancelled', 'cancelled-before-attempt', { reconciliationRequired: afterAttempt });
      // Authority and quota are checked immediately before every attempt, the first included:
      // a grant revoked, an owner changed or a quota spent while hooks ran stops the call.
      const denial = await authorize();
      if (denial === CANCELLED) return cancelled('cancelled-before-attempt', afterAttempt);
      if (denial) return finish('denied', denial, { reconciliationRequired: afterAttempt });
      let quotaOk = false;
      try {
        quotaOk = await writeStore((signal) => dependencies.consumeQuota({
          principal: call.principal, missionId: call.missionId, tool: call.tool,
        }, signal));
      } catch (error) {
        if (error instanceof AttemptCancelled) return cancelled('cancelled-before-attempt', afterAttempt);
        return deny('quota-lookup-failed');
      }
      if (!quotaOk) return finish('denied', 'quota-exhausted', { reconciliationRequired: afterAttempt });
      // Authority is read once more after quota, which can take up to the store deadline, so a grant that
      // expired or was revoked meanwhile still stops the attempt.
      const finalDenial = await authorize();
      if (finalDenial === CANCELLED) return cancelled('cancelled-before-attempt', afterAttempt);
      if (finalDenial) return finish('denied', finalDenial, { reconciliationRequired: afterAttempt });
      // A cancellation that arrived while quota was being consumed still stops the attempt.
      if (parentSignal?.aborted) return cancelled('cancelled-before-attempt', afterAttempt);
      attempts += 1;
      emit(eventBase('tool.attempt.started', null));

      let result: unknown;
      try {
        result = await withinDeadline((signal) => {
          const context: GovernedToolContext = Object.freeze({
            signal, callId: call.callId, sessionId: call.sessionId, missionId: call.missionId,
            principal: call.principal, target: call.target, attempt: attempts, sessionState,
          });
          return tool.handler(structuredClone(call.args), context);
        }, tool.timeoutMs, parentSignal);
      } catch (error) {
        // An attempt that did not settle may still be running, so it is never retried and always needs reconciliation.
        if (error instanceof AttemptCancelled) return finish('cancelled', 'cancelled-during-attempt', { reconciliationRequired: true });
        if (error instanceof AttemptTimeout) return finish('timed-out', 'attempt-timed-out', { reconciliationRequired: true });
        // The handler settled with an error, so a retry of an idempotent tool cannot overlap it.
        if (tool.idempotent && attempts < tool.maxAttempts) continue;
        return finish('failed', 'handler-failed', { reconciliationRequired: !tool.idempotent });
      }
      try {
        for (const hook of postHooks) {
          const current = result;
          const transformed = await withinDeadline((signal) => hook({ ...hookInput(), result: structuredClone(current) }, signal), tool.timeoutMs, parentSignal);
          if (transformed !== null && transformed !== undefined) {
            // A malformed redactor result must not silently release the raw value.
            const fields = readExact(transformed, ['result']);
            if (!fields) return finish('completed', 'post-hook-invalid', { resultWithheld: true });
            result = fields.result;
          }
        }
      } catch {
        return finish('completed', 'post-hook-error', { resultWithheld: true });
      }
      // The live result is read once, by the clone. The caller gets that detached copy and the receipt
      // digests the same copy, so a getter or a later mutation cannot make them differ.
      const withheld = () => finish('completed', 'result-not-digestable', { resultWithheld: true });
      let settled: unknown;
      try { settled = structuredClone(result); } catch { return withheld(); }
      const resultSha256 = digestOrNull(settled);
      if (resultSha256 === null) return withheld();
      // A handler or redactor may await while the session owner or grant changes.
      // A completed action is not replayed, but do not release its data under
      // revoked, replaced, expired, or otherwise unavailable authority.
      let resultDenial: string | null;
      try { resultDenial = await authorize(); }
      catch { return finish('completed', 'result-authorization-error', { resultWithheld: true }); }
      if (resultDenial || parentSignal?.aborted) {
        return finish('completed', `result-${resultDenial ?? CANCELLED}`, { resultWithheld: true });
      }
      return finish('completed', 'completed', { result: settled, resultSha256 });
    }
    return finish('failed', 'handler-failed', { reconciliationRequired: !tool.idempotent });
  }

  return Object.freeze({
    execute,
    /** Explicit catalog only: there is no discovery of ambient tools. */
    listTools: () => [...catalog.values()].map(({ name, capability, risk, idempotent, maxAttempts, timeoutMs }) =>
      Object.freeze({ name, capability, risk, idempotent, maxAttempts, timeoutMs })),
    /** Ends a session's gate-held state. Grants and session ownership stay in their own stores. */
    endSession: (principal: string, sessionId: string) => sessionStates.delete(stateKey(principal, sessionId)),
  });
}
