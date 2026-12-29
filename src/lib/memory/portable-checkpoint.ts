import { memoryRevisionSha256, type MemoryRecordV2 } from './memory-record-v2.ts';
import type { MemoryDraft, MemoryScope, MemoryWrite, PostgresMemoryHistoryStore } from './postgres-memory-history.ts';

/**
 * Where a task stands, written so that another agent, provider or machine can go
 * on with it. It is the text of an ordinary memory v2 record, so it gets that
 * record's history, conflict refusal, bundles and restore.
 *
 * An outside action is recorded as started before it runs. After a crash nobody
 * can tell from the checkpoint whether a started action happened, so it is never
 * run again by itself: someone has to look first. A checkpoint is data. It grants
 * no permission, and every action still needs its own authorization.
 */
export const checkpointFormat = 'glorifier-checkpoint-v1';

export interface CheckpointEffect {
  id: string;
  action: string;
  target: string;
  state: 'planned' | 'started' | 'done' | 'not-applied';
  /** Unique per attempt, so two workers can never both believe they started it. */
  claim: string | null;
  /** SHA-256 of the receipt that shows what happened. */
  evidenceSha256: string | null;
}

export interface Checkpoint {
  format: typeof checkpointFormat;
  taskId: string;
  goal: string;
  next: string[];
  effects: CheckpointEffect[];
  contextArchiveSha256: string | null;
  memoryBundleSha256: string | null;
}

const maxContentBytes = 8_192;
const maxEntries = 32;
const checkpointFields = ['contextArchiveSha256', 'effects', 'format', 'goal', 'memoryBundleSha256', 'next', 'taskId'];
const effectFields = ['action', 'claim', 'evidenceSha256', 'id', 'state', 'target'];
// Every field name in canonical order, which is plain ASCII order.
const allFields = [...checkpointFields, ...effectFields].sort((left, right) => (left < right ? -1 : 1));
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const digest = /^[0-9a-f]{64}$/;

const hasExactly = (value: unknown, fields: string[]): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const isText = (value: unknown): boolean =>
  typeof value === 'string' && value !== '' && Buffer.byteLength(value) <= 1_024 && !/\0|\p{Surrogate}/u.test(value);
const matches = (value: unknown, pattern: RegExp): boolean => typeof value === 'string' && pattern.test(value);
const isDigestOrNull = (value: unknown): boolean => value === null || matches(value, digest);

function isEffect(value: unknown): value is CheckpointEffect {
  if (!hasExactly(value, effectFields) || !matches(value.id, identifier) || !isText(value.action) || !isText(value.target)) return false;
  const claimed = matches(value.claim, identifier);
  if (value.state === 'planned') return value.claim === null && value.evidenceSha256 === null;
  if (value.state === 'started') return claimed && value.evidenceSha256 === null;
  return (value.state === 'done' || value.state === 'not-applied') && claimed && matches(value.evidenceSha256, digest);
}

export function checkCheckpoint(value: unknown): Checkpoint {
  if (!hasExactly(value, checkpointFields) || value.format !== checkpointFormat || !matches(value.taskId, identifier)
    || !isText(value.goal) || !isDigestOrNull(value.contextArchiveSha256) || !isDigestOrNull(value.memoryBundleSha256)
    || !Array.isArray(value.next) || value.next.length > maxEntries || !value.next.every(isText)
    || !Array.isArray(value.effects) || value.effects.length > maxEntries || !value.effects.every(isEffect)
    || new Set(value.effects.map(effect => effect.id)).size !== value.effects.length) throw new Error('invalid checkpoint');
  return value as unknown as Checkpoint;
}

/** Sorted fields and no spaces, like the record around it. */
export function formatCheckpoint(checkpoint: Checkpoint): string {
  const text = JSON.stringify(checkCheckpoint(checkpoint), allFields);
  if (Buffer.byteLength(text) > maxContentBytes) throw new Error('invalid checkpoint: larger than a memory record');
  return text;
}

export function parseCheckpoint(content: string): Checkpoint {
  const checkpoint = checkCheckpoint(JSON.parse(content));
  if (formatCheckpoint(checkpoint) !== content) throw new Error('invalid checkpoint: not in canonical form');
  return checkpoint;
}

const allowedNext: Record<CheckpointEffect['state'], ReadonlyArray<CheckpointEffect['state']>> = {
  planned: ['planned', 'started'], started: ['started', 'done', 'not-applied'], done: ['done'], 'not-applied': ['not-applied'],
};

/** An effect never disappears, never changes its meaning, and never becomes runnable again. */
export function checkCheckpointStep(previous: Checkpoint | null, next: Checkpoint): void {
  if (previous && (previous.taskId !== next.taskId || previous.goal !== next.goal)) throw new Error('invalid checkpoint step: another task');
  const later = new Map(next.effects.map(effect => [effect.id, effect]));
  for (const effect of previous?.effects ?? []) {
    const now = later.get(effect.id);
    later.delete(effect.id);
    if (!now || now.action !== effect.action || now.target !== effect.target || !allowedNext[effect.state].includes(now.state)
      || (effect.claim !== null && now.claim !== effect.claim)
      || (effect.evidenceSha256 !== null && now.evidenceSha256 !== effect.evidenceSha256)) {
      throw new Error(`invalid checkpoint step: effect ${effect.id}`);
    }
  }
  for (const effect of later.values()) {
    if (effect.state !== 'planned') throw new Error(`invalid checkpoint step: effect ${effect.id} was never planned`);
  }
}

/** What a new worker may do. Nothing runs while an earlier action's outcome is unknown. */
export function resumeCheckpoint(checkpoint: Checkpoint): { run: string[]; reconcile: string[]; settled: string[] } {
  const inState = (...states: string[]) => checkpoint.effects.filter(effect => states.includes(effect.state)).map(effect => effect.id);
  const reconcile = inState('started');
  return { run: reconcile.length > 0 ? [] : inState('planned'), reconcile, settled: inState('done', 'not-applied') };
}

/** Saves checkpoints as memory records. A stale writer gets a conflict and must read again. */
export class CheckpointHistory {
  constructor(private readonly store: PostgresMemoryHistoryStore, private readonly scope: MemoryScope) {}

  private draft(checkpoint: Checkpoint): MemoryDraft {
    return {
      tenantId: this.scope.tenantId, subjectId: this.scope.subjectId, memoryKey: `checkpoint.${checkpoint.taskId}`,
      category: 'episode', content: formatCheckpoint(checkpoint), sourceRef: `checkpoint ${checkpoint.taskId}`,
      classification: 'internal',
    };
  }

  begin(checkpoint: Checkpoint): Promise<MemoryWrite> {
    checkCheckpointStep(null, checkpoint);
    return this.store.create(this.draft(checkpoint));
  }

  advance(from: MemoryRecordV2, checkpoint: Checkpoint): Promise<MemoryWrite> {
    checkCheckpointStep(parseCheckpoint(from.content), checkpoint);
    return this.store.revise(this.draft(checkpoint), memoryRevisionSha256(from));
  }

  async read(taskId: string): Promise<{ record: MemoryRecordV2; checkpoint: Checkpoint } | null> {
    const record = await this.store.get(this.scope, `checkpoint.${taskId}`);
    return record && { record, checkpoint: parseCheckpoint(record.content) };
  }
}
