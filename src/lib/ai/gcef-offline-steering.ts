/**
 * Application adapter for a single trusted, local GCEF ActiveView.
 * No default worker, live registration, inference, persistence or grant source.
 * The host owns stop() and the view. Only proposals may come from a planner.
 */
import { createHash } from 'node:crypto';
import {
  createGovernedToolGate,
  type GovernedToolDefinition,
  type GovernedToolGateDependencies,
  type GovernedToolReceipt,
} from './agent-harness-tool-gate.ts';

type Step = Readonly<{ action: 'scroll'; direction: 'top' | 'bottom' }>
  | Readonly<{ action: 'fill'; value: 'Needs review' }>;
type Expected = 'top' | 'bottom' | 'marked';
type Frame = { revision: number };
type Binding = Readonly<{ principal: string; sessionId: string; missionId: string; viewId: string }>;

export interface OfflineEvidenceView {
  /** Monotonic for the life of this view, including operator edits and focus changes. */
  revision(): number;
  /** Compare revision and cancellation at the worker boundary, apply once, then
   * verify the postcondition locally. Never return pixels, notes or page text. */
  apply(revision: number, step: Step, signal: AbortSignal): Promise<Frame & { observed: Expected }>;
}

function validFrame(value: unknown): value is Frame {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { revision } = value as Frame;
  return Object.keys(value).length === 1 && Object.hasOwn(value, 'revision')
    && Number.isSafeInteger(revision) && revision >= 0;
}

const boundViews = new WeakSet<OfflineEvidenceView>();
const viewIdentifier = /^[a-zA-Z0-9_-]{1,80}$/;
const callIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,239}$/;

/** The trusted host can construct the exact grant scope before the proposal.
 * This only encodes scope; it never issues a grant. */
export function offlineSteeringGrantTarget(viewId: string, revision: number, callId: string): string {
  if (typeof viewId !== 'string' || !viewIdentifier.test(viewId)
    || !Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER
    || typeof callId !== 'string' || !callIdentifier.test(callId)) {
    throw new Error('Invalid offline action scope');
  }
  return 'gcef:offline:' + viewId + ':r' + revision + ':' + createHash('sha256').update(callId).digest('hex');
}

// One fixed application catalog serves both rehearsal and the existing gate.
const OFFLINE_ACTION_LIMIT = 8;
const offlineActions = new Map<string, { name: string; step: Step; expected: Expected }>([
  ['scroll to top', { name: 'gcef.offline.top', step: { action: 'scroll', direction: 'top' }, expected: 'top' }],
  ['scroll to bottom', { name: 'gcef.offline.bottom', step: { action: 'scroll', direction: 'bottom' }, expected: 'bottom' }],
  ['mark for review', { name: 'gcef.offline.mark', step: { action: 'fill', value: 'Needs review' }, expected: 'marked' }],
]);

function actionRisk(step: Step): 'high' | 'low' {
  return step.action === 'fill' ? 'high' : 'low';
}

function refusedPlan(reason: 'invalid-plan' | 'unsupported-command') {
  return Object.freeze({ status: 'refused' as const, reason, authorizesAction: false as const });
}

/**
 * Advisory rehearsal of a bounded sequence of literal offline commands.
 * This application-layer preview has no worker, view, grant, receipt or dispatch
 * authority. It never echoes unknown text or consumes a mission's quota.
 * Each eventual action still needs a fresh observation and the existing gate.
 */
export function rehearseOfflineSteering(commands: unknown) {
  try {
    if (!Array.isArray(commands)) return refusedPlan('invalid-plan');
    // Read once: a proxy can answer each read differently, or with NaN.
    const count = commands.length;
    if (!Number.isSafeInteger(count) || count < 1 || count > OFFLINE_ACTION_LIMIT) return refusedPlan('invalid-plan');
    const steps = [];
    for (let index = 0; index < count; index++) {
      // Reject sparse arrays and accessor values; input is expected to be JSON.
      const item = Object.getOwnPropertyDescriptor(commands, String(index));
      const action = item && Object.hasOwn(item, 'value') && typeof item.value === 'string' ? offlineActions.get(item.value) : undefined;
      if (!action) return refusedPlan('unsupported-command');
      const risk = actionRisk(action.step);
      steps.push(Object.freeze({
        index,
        capability: action.name,
        risk,
        geasGrantRequired: true as const,
        humanApprovalRequired: risk === 'high',
        freshObservationRequired: true as const,
      }));
    }
    return Object.freeze({
      status: 'preview-only' as const,
      authorizesAction: false as const,
      steps: Object.freeze(steps),
    });
  } catch {
    // A revoked proxy or a throwing trap is a refusal. Its error may carry input text.
    return refusedPlan('invalid-plan');
  }
}

type Reply = GovernedToolReceipt | 'stopped' | 'busy' | 'unsupported' | 'stale-view' | 'action-limit';

export function createOfflineSteering(
  { principal, sessionId, missionId, viewId }: Binding,
  stores: Omit<GovernedToolGateDependencies, 'catalog'>,
  view: OfflineEvidenceView,
) {
  if (typeof viewId !== 'string' || !viewIdentifier.test(viewId)) {
    throw new Error('Invalid offline view id');
  }
  // The gate would refuse every proposal of such a session, so refuse the session instead.
  if ([principal, sessionId, missionId].some((id) => typeof id !== 'string' || !callIdentifier.test(id))) {
    throw new Error('Invalid offline session binding');
  }
  const targetPrefix = 'gcef:offline:' + viewId + ':r';
  const controller = new AbortController();
  const stop = () => controller.abort();
  const revision = view.revision.bind(view);
  const apply = view.apply.bind(view);
  let busy = false;
  let dispatched = 0;
  let minRevision = 0;
  const fresh = (n: number) => Number.isSafeInteger(n) && n >= minRevision && n < Number.MAX_SAFE_INTEGER && revision() === n;

  function tool(name: string, step: Step, expected: Expected): GovernedToolDefinition<Frame, Frame> {
    return {
      name, capability: name,
      risk: actionRisk(step),
      costMicrousd: 0, timeoutMs: 6000, idempotent: false, maxAttempts: 1,
      validateTarget: (candidate) => candidate.startsWith(targetPrefix) && /^(?:0|[1-9]\d{0,15}):[a-f0-9]{64}$/.test(candidate.slice(targetPrefix.length)),
      validateArgs: validFrame,
      async handler(frame, context) {
        // Grants and quota can take time. A previously valid view may now be stale.
        if (context.target !== offlineSteeringGrantTarget(viewId, frame.revision, context.callId) || !fresh(frame.revision) || context.signal.aborted || dispatched >= OFFLINE_ACTION_LIMIT) {
          throw new Error('Offline dispatch refused');
        }
        dispatched += 1;
        const { revision: next, observed } = await apply(frame.revision, Object.freeze(step), context.signal);
        if (context.signal.aborted || observed !== expected || next !== frame.revision + 1 || !fresh(next)) {
          throw new Error('Unconfirmed offline action');
        }
        minRevision = next;
        return { revision: next };
      },
    };
  }

  const catalog = new Map([...offlineActions].map(([command, action]) =>
    [command, tool(action.name, action.step, action.expected)] as const));
  // A resolver may normalize its request in place. Keep the original frame
  // private so the handler sees the same revision the receipt digested.
  const resolveGrant = stores.resolveGrant.bind(stores);
  const gate = createGovernedToolGate({
    // Copy policy accessors explicitly, including inherited hooks and clocks.
    preToolUse: stores.preToolUse,
    postToolUse: stores.postToolUse,
    storeTimeoutMs: stores.storeTimeoutMs,
    now: stores.now?.bind(stores),
    onEvent: stores.onEvent?.bind(stores),
    catalog: [...catalog.values()],
    resolveGrant: (call, signal) => resolveGrant(structuredClone(call), signal),
    resolveSessionPrincipal: stores.resolveSessionPrincipal.bind(stores),
    claimCall: stores.claimCall.bind(stores),
    consumeQuota: stores.consumeQuota.bind(stores),
  });
  // Bind last, with the check and the insertion together: a rejected
  // configuration leaves the view unused, and no host code runs in between.
  if (boundViews.has(view)) throw new Error('Offline view already bound');
  boundViews.add(view);

  async function propose(callId: string, command: string, observedRevision: number): Promise<Reply> {
    if (controller.signal.aborted) return 'stopped';
    if (busy) return 'busy'; // No queue that might execute after a takeover.
    if (dispatched >= OFFLINE_ACTION_LIMIT) return 'action-limit';
    const definition = catalog.get(command);
    if (!definition || typeof callId !== 'string' || !callIdentifier.test(callId)) return 'unsupported';
    busy = true;
    try {
      if (!fresh(observedRevision)) return 'stale-view';
      const { receipt } = await gate.execute({
        callId, principal, sessionId, missionId, tool: definition.name,
        target: offlineSteeringGrantTarget(viewId, observedRevision, callId),
        args: { revision: observedRevision },
      }, { signal: controller.signal });
      // Unfinished writes, cancellations during dispatch and failed postconditions
      // all require a host decision. There is no retry or resume on this binding.
      if (receipt.reconciliationRequired || receipt.resultWithheld) stop();
      return receipt;
    } catch {
      stop();
      throw new Error('Offline session unavailable');
    } finally {
      busy = false;
    }
  }

  return Object.freeze({ propose, stop });
}
