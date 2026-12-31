// Internal, opt-in adapter for the existing provenance chain. Never call it from
// a request body or a scheduler without independently authorized scope/capacity.
// Digest bindings supplement (not replace) the independently retained evidence.
import {
  appendProvenanceEventOnce, canonicalize, findProvenanceEvent,
  isProvenanceEventIntact, type ProvenanceEvent,
} from './provenance';

const prefix = 'runtime-assurance:v1:';
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && /[1-9a-f]/.test(value);
export const isReservedAssuranceReference = (ref: string): boolean =>
  ref.trim().toLowerCase().startsWith(prefix);

export type AssuranceBinding = {
  challenge: string;
  monitorDigest: string;
  evidenceBundleSha256: string;
  complete: boolean;
};
type Anchor = { phase: 'monitor' | 'pair'; eventHash: string };
type Ledger = {
  find(ref: string): Promise<ProvenanceEvent | null>;
  append(ref: string, actor: string, payload: Record<string, unknown>): Promise<ProvenanceEvent>;
};
const provenanceLedger: Ledger = {
  find: ref => findProvenanceEvent('evidence', ref),
  append: async (ref, actor, payload) =>
    (await appendProvenanceEventOnce('evidence', actor, payload, ref)).event,
};
const deny = (): never => { throw new Error('ASSURANCE_PROVENANCE_REFUSED'); };

/**
 * The trusted host must supply a fresh authorization and capacity check on
 * every read/write. No default authorization, credentials or active schedule.
 * The same challenge cannot be rebound by another process using this ledger.
 * A retained anchor detects missing/changed rows upon recovery; this is not
 * a proof against rollback of both the database and independent anchor.
 */
export function createAssuranceProvenance({
  actor, authorize, ledger = provenanceLedger,
}: {
  actor: string;
  authorize: (binding: Readonly<AssuranceBinding>) => Promise<boolean>;
  ledger?: Ledger;
}) {
  if (typeof actor !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(actor) ||
      typeof authorize !== 'function') deny();
  return async (input: AssuranceBinding, anchor?: Anchor) => {
    const { challenge, monitorDigest, evidenceBundleSha256, complete } = input;
    if (!digest(challenge) || !digest(monitorDigest) || !digest(evidenceBundleSha256) ||
        typeof complete !== 'boolean') deny();
    const binding = Object.freeze({ challenge, monitorDigest, evidenceBundleSha256, complete });
    const permit = async () => { if (await authorize(binding) !== true) deny(); };
    const ref = (phase: Anchor['phase']) => prefix + challenge + ':' + phase;
    const monitor = { kind: 'runtime-assurance-monitor/v1', challenge, monitorDigest };
    const pair = { kind: 'runtime-assurance-pair/v1', challenge, monitorDigest, evidenceBundleSha256 };
    function intact(event: ProvenanceEvent | null, phase: Anchor['phase'], payload: Record<string, unknown>): ProvenanceEvent {
      if (!event || !isProvenanceEventIntact(event) || event.type !== 'evidence' ||
          event.actorId !== actor || event.externalRef !== ref(phase) ||
          canonicalize(event.payload) !== canonicalize(payload)) return deny();
      return event;
    }
    const retained = anchor === undefined ? undefined : Object.freeze({ ...anchor });
    let retainedPrimaryHash: string | undefined;
    let existingPair: ProvenanceEvent | null = null;
    if (retained !== undefined) {
      if (!['monitor', 'pair'].includes(retained.phase) || !digest(retained.eventHash) ||
          (retained.phase === 'pair' && !complete)) deny();
      await permit();
      const event = intact(await ledger.find(ref(retained.phase)), retained.phase,
        retained.phase === 'monitor' ? monitor : pair);
      if (event.eventHash !== retained.eventHash) deny();
      if (retained.phase === 'pair') existingPair = event;
    }
    // Even without a retained anchor, an existing final pair must have its
    // earlier monitor reservation. An unanchored replay must not recreate it.
    if (retained?.phase !== 'pair') {
      await permit();
      existingPair = await ledger.find(ref('pair'));
    }
    if (existingPair !== null) {
      if (!complete) deny();
      const event = intact(existingPair, 'pair', pair);
      await permit();
      const primary = intact(await ledger.find(ref('monitor')), 'monitor', monitor);
      if (!Number.isSafeInteger(primary.sequence) || !Number.isSafeInteger(event.sequence) ||
          primary.sequence < 1 || primary.sequence >= event.sequence) deny();
      retainedPrimaryHash = primary.eventHash;
    }
    await permit();
    const primary = intact(await ledger.append(ref('monitor'), actor, monitor), 'monitor', monitor);
    // Recheck the exact row returned by the atomic append, not just the earlier lookup.
    if ((retained?.phase === 'monitor' && primary.eventHash !== retained.eventHash) ||
        (retainedPrimaryHash !== undefined && primary.eventHash !== retainedPrimaryHash)) deny();
    if (!complete) {
      await permit();
      // A pending receipt cannot replace a final pair. A concurrent final
      // append may linearize after this lookup; neither result authorizes work.
      if (await ledger.find(ref('pair'))) deny();
      return { phase: 'monitor' as const, eventHash: primary.eventHash, retainedAnchorMatched: retained?.phase === 'monitor' && primary.eventHash === retained.eventHash };
    }
    await permit();
    const final = intact(await ledger.append(ref('pair'), actor, pair), 'pair', pair);
    if ((existingPair !== null && final.eventHash !== existingPair.eventHash) ||
        !Number.isSafeInteger(primary.sequence) || !Number.isSafeInteger(final.sequence) ||
        primary.sequence < 1 || primary.sequence >= final.sequence) deny();
    return { phase: 'pair' as const, eventHash: final.eventHash, retainedAnchorMatched: retained?.phase === 'pair' && final.eventHash === retained.eventHash };
  };
}
