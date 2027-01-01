import crypto from 'node:crypto';
import { AmbiguousProviderExecutionError, completionEvidence, describeCompletion, isIncompleteProviderResponseError, servedModelEvidence, type AICompletion } from './ai/completion';
import { boundedInteger } from './api-failure';
import { getPostgresPool } from './db/postgres';
import type { AIResponse } from './ai/types';
import { listAgentCards, routeAgentCapability } from './agent-runtime';
import { A2A_UNKNOWN_OUTCOME_ERROR } from './a2a-v1';

export type A2ATaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'blocked' | 'degraded' | 'canceled';
/** A list filter tells apart the blocked tasks that may have run; `blocked` alone means refused. */
export type A2ATaskStatusFilter = A2ATaskStatus | 'unknown-outcome';
export type A2AProtocol = 'A2A' | 'MCP' | 'GLORIFIER-A2A-v1';

export interface A2ATask {
  id: string;
  parentTaskId: string | null;
  requesterAgentId: string;
  targetAgentId: string | null;
  capability: string;
  objective: string;
  input: unknown;
  status: A2ATaskStatus;
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
  result?: unknown;
  error?: string;
  evidenceId?: string;
}

export interface A2AHandoff {
  protocol: A2AProtocol;
  version: '1';
  handoffId: string;
  taskId: string;
  fromAgentId: string;
  toAgentId: string;
  capability: string;
  objective: string;
  payload: unknown;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  signature: string;
  signatureAlgorithm: 'HMAC-SHA256';
}

const memoryTasks = new Map<string, A2ATask>();
const memoryIdempotencyTasks = new Map<string, string>();
const memoryHandoffs = new Map<string, A2AHandoff>();
let initializationPromise: Promise<void> | null = null;
type A2APersistenceMode = 'not-initialized' | 'memory-only' | 'initializing' | 'postgres' | 'failed';
let initializationState: A2APersistenceMode = 'not-initialized';
let initializationFailure = false;

export function getA2ARuntimeStatus() {
  const mode: A2APersistenceMode = !process.env.DATABASE_URL
    ? 'memory-only'
    : initializationState;
  return {
    mode,
    initialized: mode === 'postgres' || mode === 'memory-only',
    durable: mode === 'postgres',
    lastFailure: initializationFailure ? 'database-initialization-failed' : null,
  };
}

function a2aIdempotencyCacheKey(requesterAgentId: string, idempotencyKey: string): string {
  return JSON.stringify([requesterAgentId, idempotencyKey]);
}

function signingSecret() {
  return String(process.env.GLORIFIER_A2A_SIGNING_SECRET || '').trim();
}

function canonical(value: unknown) {
  return JSON.stringify(value);
}

function signatureInput(h: Omit<A2AHandoff, 'signature'>) {
  return canonical({
    protocol: h.protocol, version: h.version, handoffId: h.handoffId, taskId: h.taskId,
    fromAgentId: h.fromAgentId, toAgentId: h.toAgentId, capability: h.capability,
    objective: h.objective, payload: h.payload, issuedAt: h.issuedAt, expiresAt: h.expiresAt, nonce: h.nonce,
    signatureAlgorithm: h.signatureAlgorithm
  });
}

function sign(h: Omit<A2AHandoff, 'signature'>) {
  const secret = signingSecret();
  if (!secret) throw new Error('A2A signing is not configured');
  return crypto.createHmac('sha256', secret).update(signatureInput(h)).digest('base64url');
}

export function initializeA2ARuntime(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    initializationState = 'memory-only';
    initializationFailure = false;
    console.warn('[A2A] DATABASE_URL is not configured; persistent task runtime initialization skipped.');
    return Promise.resolve();
  }
  if (initializationPromise) return initializationPromise;
  initializationState = 'initializing';
  initializationFailure = false;
  initializationPromise = getPostgresPool().query(`
    CREATE TABLE IF NOT EXISTS a2a_tasks (
      id TEXT PRIMARY KEY,
      parent_task_id TEXT,
      requester_agent_id TEXT NOT NULL,
      target_agent_id TEXT,
      capability TEXT NOT NULL,
      objective TEXT NOT NULL,
      input JSONB,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      result JSONB,
      error TEXT,
      evidence_id TEXT,
      idempotency_key TEXT,
      idempotency_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE a2a_tasks ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
    ALTER TABLE a2a_tasks ADD COLUMN IF NOT EXISTS idempotency_hash TEXT;
    CREATE INDEX IF NOT EXISTS idx_a2a_tasks_status ON a2a_tasks(status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_a2a_tasks_requester_idempotency
      ON a2a_tasks(requester_agent_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS a2a_handoffs (
      handoff_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      from_agent_id TEXT NOT NULL,
      to_agent_id TEXT NOT NULL,
      envelope JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).then(() => {
    initializationState = 'postgres';
    initializationFailure = false;
  }).catch((error) => {
    initializationState = 'failed';
    initializationFailure = true;
    initializationPromise = null;
    console.warn('[A2A] persistence initialization deferred:', error?.message);
    throw error;
  });
  return initializationPromise;
}

async function persistTaskDurably(task: A2ATask): Promise<void> {
  // Creation never edits an existing row. In particular, a delayed legacy
  // insert must not replace a canceled, claimed, completed or quarantined task.
  if (task.status !== 'queued' || task.attempts !== 0) {
    throw new Error('Only an unclaimed A2A task can be inserted.');
  }
  await getPostgresPool().query(
    `INSERT INTO a2a_tasks(id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,attempts,max_attempts,result,error,evidence_id,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT(id) DO NOTHING`,
    [task.id, task.parentTaskId, task.requesterAgentId, task.targetAgentId, task.capability, task.objective,
      task.input ?? null, task.status, task.attempts, task.maxAttempts, task.result ?? null, task.error ?? null,
      task.evidenceId ?? null, task.createdAt, task.updatedAt]
  );
}

function persistTask(task: A2ATask) {
  memoryTasks.set(task.id, task);
  if (!process.env.DATABASE_URL) return;
  void persistTaskDurably(task).catch(error =>
    console.warn('[A2A] task persistence deferred:', error?.message),
  );
}

function persistHandoff(h: A2AHandoff) {
  memoryHandoffs.set(h.handoffId, h);
}

/**
 * With durable storage configured, the signed hand-off record must be stored before the
 * receiving agent runs, so a completed task never cites a hand-off that was never recorded.
 */
async function persistHandoffDurably(h: A2AHandoff): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  await getPostgresPool().query(
    'INSERT INTO a2a_handoffs(handoff_id,task_id,from_agent_id,to_agent_id,envelope) VALUES($1,$2,$3,$4,$5) ON CONFLICT(handoff_id) DO NOTHING',
    [h.handoffId, h.taskId, h.fromAgentId, h.toAgentId, h]
  );
}

export function getA2AProtocolManifest() {
  return {
    protocol: 'GLORIFIER-A2A-v1',
    interoperableProtocols: ['A2A', 'MCP'],
    discovery: '/.well-known/glorifier-agent.json',
    taskEndpoint: '/api/a2a/tasks',
    handoffEndpoint: '/api/a2a/handoffs',
    lifecycle: ['queued','running','completed','failed','blocked','degraded','canceled'],
    security: ['agent-identity','capability-authorization','HMAC-SHA256-signed-handoffs','expiry','nonce','audit-trail'],
    truthBoundary: 'A task result is not verified truth until linked to qualifying external evidence.',
    financialBoundary: 'No autonomous trading, withdrawal, transfer, or fund movement.',
    humanAuthority: true
  } as const;
}

export function discoverA2ACapabilities() {
  return listAgentCards().map(agent => ({
    agentId: agent.id,
    name: agent.name,
    role: agent.role,
    capabilities: agent.capabilities,
    protocol: agent.protocol,
    endpoint: agent.endpoint,
    status: agent.status
  }));
}

type CreateA2ATaskInput = {
  requesterAgentId: string;
  targetAgentId?: string;
  capability: string;
  objective: string;
  input?: unknown;
  parentTaskId?: string;
  maxAttempts?: number;
  /** A2A message replay key; scoped to the authenticated requester. */
  idempotencyKey?: string;
};

export type A2ATaskPersistenceQuery = (
  sql: string,
  values?: unknown[],
) => Promise<{ rows: Array<Record<string, unknown>> }>;

export class A2AIdempotencyConflictError extends Error {
  constructor() {
    super('A2A messageId was already used by this requester with different content.');
    this.name = 'A2AIdempotencyConflictError';
  }
}

export class A2AInvalidPageTokenError extends Error {
  constructor() {
    super('A2A page token is invalid or does not match the current filters.');
    this.name = 'A2AInvalidPageTokenError';
  }
}

function buildA2ATask(input: CreateA2ATaskInput): A2ATask {
  const now = new Date().toISOString();
  return {
    id: `a2a-${crypto.randomUUID()}`,
    parentTaskId: input.parentTaskId || null,
    requesterAgentId: input.requesterAgentId,
    targetAgentId: input.targetAgentId || null,
    capability: input.capability.trim().toLowerCase(),
    objective: input.objective,
    input: input.input ?? null,
    status: 'queued',
    attempts: 0,
    maxAttempts: boundedInteger(input.maxAttempts, 3, 5),
    createdAt: now,
    updatedAt: now
  };
}

export function createA2ATask(input: CreateA2ATaskInput) {
  const task = buildA2ATask(input);
  persistTask(task);
  return task;
}

export async function createA2ATaskForProtocol(input: CreateA2ATaskInput): Promise<A2ATask> {
  if (!process.env.DATABASE_URL) {
    throw new Error('A2A persistent task storage is not configured.');
  }
  await initializeA2ARuntime();
  if (input.idempotencyKey !== undefined) {
    return createA2ATaskWithIdempotency(input, async (sql, values = []) => {
      const result = await getPostgresPool().query(sql, values);
      return { rows: result.rows as Array<Record<string, unknown>> };
    });
  }
  const task = buildA2ATask(input);
  await persistTaskDurably(task);
  memoryTasks.set(task.id, task);
  return task;
}

export function getA2ATask(id: string) {
  return memoryTasks.get(id) || null;
}

function mapPersistedA2ATask(row: Record<string, unknown>): A2ATask {
  const validStatuses: A2ATaskStatus[] = ['queued', 'running', 'completed', 'failed', 'blocked', 'degraded', 'canceled'];
  const status = String(row.status);
  if (!validStatuses.includes(status as A2ATaskStatus)) {
    throw new Error('Persisted A2A task has an unknown status.');
  }
  const toIso = (value: unknown, field: string): string => {
    const date = value instanceof Date ? value : new Date(String(value));
    if (!Number.isFinite(date.getTime())) {
      throw new Error(`Persisted A2A task has an invalid ${field} timestamp.`);
    }
    return date.toISOString();
  };
  return {
    id: String(row.id),
    parentTaskId: row.parent_task_id === null ? null : String(row.parent_task_id),
    requesterAgentId: String(row.requester_agent_id),
    targetAgentId: row.target_agent_id === null ? null : String(row.target_agent_id),
    capability: String(row.capability),
    objective: String(row.objective),
    input: row.input ?? null,
    status: status as A2ATaskStatus,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    createdAt: toIso(row.created_at, 'created_at'),
    updatedAt: toIso(row.updated_at, 'updated_at'),
    ...(row.result === null || row.result === undefined ? {} : { result: row.result }),
    ...(row.error === null || row.error === undefined ? {} : { error: String(row.error) }),
    ...(row.evidence_id === null || row.evidence_id === undefined ? {} : { evidenceId: String(row.evidence_id) }),
  };
}

const compareCanonicalKeys = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

function canonicalizeIdempotencyValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeIdempotencyValue);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort(compareCanonicalKeys).map((key) => [key, canonicalizeIdempotencyValue(record[key])]),
    );
  }
  return value;
}

/**
 * The A2A adapter derives an objective by serializing Part.data. Canonicalize
 * that derived objective only when it exactly matches the persisted parts;
 * retain all other caller-supplied objective strings unchanged.
 */
function canonicalizeA2ADataObjective(input: CreateA2ATaskInput): string {
  const taskInput = input.input;
  if (!taskInput || typeof taskInput !== 'object' || Array.isArray(taskInput)) {
    return input.objective;
  }
  const parts = (taskInput as Record<string, unknown>).parts;
  if (!Array.isArray(parts) || parts.length === 0) return input.objective;

  const rawParts: string[] = [];
  const canonicalParts: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return input.objective;
    const record = part as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, 'data')) {
      let rawData: string | undefined;
      let canonicalData: string | undefined;
      try {
        rawData = JSON.stringify(record.data);
        canonicalData = JSON.stringify(canonicalizeIdempotencyValue(record.data));
      } catch {
        return input.objective;
      }
      if (typeof rawData !== 'string' || typeof canonicalData !== 'string') return input.objective;
      rawParts.push(rawData);
      canonicalParts.push(canonicalData);
      continue;
    }
    if (typeof record.text === 'string') {
      rawParts.push(record.text);
      canonicalParts.push(record.text);
      continue;
    }
    return input.objective;
  }

  return rawParts.join('\n') === input.objective
    ? canonicalParts.join('\n')
    : input.objective;
}

function a2aTaskRequestFingerprint(input: CreateA2ATaskInput): string {
  const semanticRequest = {
    requesterAgentId: input.requesterAgentId,
    targetAgentId: input.targetAgentId || null,
    capability: input.capability.trim().toLowerCase(),
    objective: canonicalizeA2ADataObjective(input),
    input: input.input ?? null,
    parentTaskId: input.parentTaskId || null,
    maxAttempts: boundedInteger(input.maxAttempts, 3, 5),
  };
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalizeIdempotencyValue(semanticRequest)))
    .digest('hex');
}

/**
 * Persist one A2A task with an atomic requester-scoped idempotency key.
 * Exact retries return the first stored task; key reuse with different content
 * raises A2AIdempotencyConflictError without changing the existing row.
 */
export async function createA2ATaskWithIdempotency(
  input: CreateA2ATaskInput,
  query: A2ATaskPersistenceQuery,
): Promise<A2ATask> {
  const idempotencyKey = typeof input.idempotencyKey === 'string'
    ? input.idempotencyKey.trim()
    : '';
  if (!idempotencyKey || idempotencyKey.length > 256) {
    throw new Error('A2A idempotency key must contain 1 through 256 characters.');
  }

  const task = buildA2ATask(input);
  const fingerprint = a2aTaskRequestFingerprint(input);
  // Resolve both first submissions and retries in one atomic statement. The
  // no-op conflict update returns the original row so a concurrent retry cannot
  // observe a missing record between INSERT and SELECT.
  const persistedResult = await query(
    `INSERT INTO a2a_tasks(
       id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
       attempts,max_attempts,result,error,evidence_id,created_at,updated_at,idempotency_key,idempotency_hash
     )
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (requester_agent_id,idempotency_key)
       WHERE idempotency_key IS NOT NULL
       DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
     RETURNING id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
               attempts,max_attempts,result,error,evidence_id,created_at,updated_at,idempotency_hash`,
    [
      task.id, task.parentTaskId, task.requesterAgentId, task.targetAgentId, task.capability,
      task.objective, JSON.stringify(task.input ?? null), task.status, task.attempts,
      task.maxAttempts, task.result ?? null, task.error ?? null, task.evidenceId ?? null,
      task.createdAt, task.updatedAt, idempotencyKey, fingerprint,
    ],
  );
  const persistedRow = persistedResult.rows[0];
  if (!persistedRow) {
    throw new Error('A2A idempotency upsert returned no persisted task.');
  }
  if (String(persistedRow.idempotency_hash || '') !== fingerprint) {
    throw new A2AIdempotencyConflictError();
  }

  const persistedTask = mapPersistedA2ATask(persistedRow);
  memoryTasks.set(persistedTask.id, persistedTask);
  memoryIdempotencyTasks.set(a2aIdempotencyCacheKey(persistedTask.requesterAgentId, idempotencyKey), persistedTask.id);
  return persistedTask;
}





/**
 * Look up an existing A2A message key within the authenticated requester's
 * namespace. This is used only to decide whether a terminal-task request may
 * proceed to the atomic create/upsert, which still validates the full payload
 * fingerprint before returning an existing task.
 */
export async function getA2ATaskForIdempotencyKeyForProtocol(
  requesterAgentId: string,
  idempotencyKey: string,
): Promise<A2ATask | null> {
  const requester = typeof requesterAgentId === 'string' ? requesterAgentId.trim() : '';
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!requester || !key || key.length > 256) return null;

  if (!process.env.DATABASE_URL) {
    const taskId = memoryIdempotencyTasks.get(a2aIdempotencyCacheKey(requester, key));
    const task = taskId ? memoryTasks.get(taskId) : null;
    return task?.requesterAgentId === requester ? task : null;
  }

  await initializeA2ARuntime();
  const result = await getPostgresPool().query(
    `SELECT id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
            attempts,max_attempts,result,error,evidence_id,created_at,updated_at
       FROM a2a_tasks
      WHERE requester_agent_id = $1 AND idempotency_key = $2
      LIMIT 1`,
    [requester, key],
  );
  const row = result.rows[0];
  if (!row) return null;
  const task = mapPersistedA2ATask(row);
  memoryTasks.set(task.id, task);
  memoryIdempotencyTasks.set(a2aIdempotencyCacheKey(requester, key), task.id);
  return task;
}

export function listA2ATasks(limit = 50, requesterAgentId?: string, allowAll = false) {
  const requester = typeof requesterAgentId === 'string' ? requesterAgentId.trim() : undefined;
  if (requesterAgentId !== undefined && !requester && !allowAll) return [];
  if (!requester && !allowAll) return [];
  const boundedLimit = Math.max(1, Math.min(100, Number.isFinite(limit) ? Math.floor(limit) : 50));
  return [...memoryTasks.values()]
    .filter((task) => allowAll || task.requesterAgentId === requester)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, boundedLimit);
}

/** Read persisted A2A tasks with requester filtering applied in SQL before pagination. */
export async function listA2ATasksForProtocol(
  limit = 50,
  requesterAgentId?: string,
  allowAll = false,
): Promise<A2ATask[]> {
  const requester = typeof requesterAgentId === 'string' ? requesterAgentId.trim() : undefined;
  if (requesterAgentId !== undefined && !requester && !allowAll) return [];
  if (!requester && !allowAll) return [];
  if (!process.env.DATABASE_URL) return listA2ATasks(limit, requester, allowAll);

  await initializeA2ARuntime();
  const boundedLimit = Math.max(1, Math.min(100, Number.isFinite(limit) ? Math.floor(limit) : 50));
  const result = await getPostgresPool().query(
    requester && !allowAll
      ? `SELECT id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
                attempts,max_attempts,result,error,evidence_id,created_at,updated_at
         FROM a2a_tasks
         WHERE requester_agent_id = $1
         ORDER BY created_at DESC
         LIMIT $2`
      : `SELECT id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
                attempts,max_attempts,result,error,evidence_id,created_at,updated_at
         FROM a2a_tasks
         ORDER BY created_at DESC
         LIMIT $1`,
    requester && !allowAll ? [requester, boundedLimit] : [boundedLimit],
  );
  const tasks = result.rows.map((row) => mapPersistedA2ATask(row));
  for (const task of tasks) memoryTasks.set(task.id, task);
  return tasks;
}


export interface A2ATaskPageRequest {
  requesterAgentId: string;
  pageSize: number;
  pageToken?: string;
  contextId?: string;
  statuses?: A2ATaskStatusFilter[];
  statusTimestampAfter?: string;
}

export interface A2ATaskPage {
  tasks: A2ATask[];
  nextPageToken: string;
  pageSize: number;
  totalSize: number;
}

interface A2ATaskPageCursor {
  version: 1;
  requesterAgentId: string;
  contextId: string | null;
  statuses: A2ATaskStatusFilter[] | null;
  statusTimestampAfter: string | null;
  updatedAt: string;
  id: string;
}

function pageFiltersMatch(cursor: A2ATaskPageCursor, request: A2ATaskPageRequest): boolean {
  return cursor.version === 1 &&
    cursor.requesterAgentId === request.requesterAgentId &&
    cursor.contextId === (request.contextId || null) &&
    JSON.stringify(cursor.statuses) === JSON.stringify(request.statuses || null) &&
    cursor.statusTimestampAfter === (request.statusTimestampAfter || null);
}

function decodeA2ATaskPageCursor(token: string, request: A2ATaskPageRequest): A2ATaskPageCursor {
  if (!token || token.length > 2048) throw new A2AInvalidPageTokenError();
  try {
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Partial<A2ATaskPageCursor>;
    const knownStatuses: A2ATaskStatusFilter[] = ['queued', 'running', 'completed', 'failed', 'blocked', 'unknown-outcome', 'degraded', 'canceled'];
    if (decoded.version !== 1 || typeof decoded.requesterAgentId !== 'string' ||
        typeof decoded.updatedAt !== 'string' || !Number.isFinite(Date.parse(decoded.updatedAt)) ||
        typeof decoded.id !== 'string' || !decoded.id ||
        !(decoded.contextId === null || typeof decoded.contextId === 'string') ||
        !(decoded.statuses === null || (Array.isArray(decoded.statuses) &&
          decoded.statuses.every((status) => knownStatuses.includes(status)))) ||
        !(decoded.statusTimestampAfter === null || (typeof decoded.statusTimestampAfter === 'string' &&
          Number.isFinite(Date.parse(decoded.statusTimestampAfter))))) {
      throw new A2AInvalidPageTokenError();
    }
    const cursor = decoded as A2ATaskPageCursor;
    if (!pageFiltersMatch(cursor, request)) throw new A2AInvalidPageTokenError();
    return cursor;
  } catch {
    throw new A2AInvalidPageTokenError();
  }
}

function encodeA2ATaskPageCursor(task: A2ATask, request: A2ATaskPageRequest): string {
  const cursor: A2ATaskPageCursor = {
    version: 1,
    requesterAgentId: request.requesterAgentId,
    contextId: request.contextId || null,
    statuses: request.statuses || null,
    statusTimestampAfter: request.statusTimestampAfter || null,
    updatedAt: task.updatedAt,
    id: task.id,
  };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

const filterStatus = (task: A2ATask): A2ATaskStatusFilter =>
  task.status === 'blocked' && task.error === A2A_UNKNOWN_OUTCOME_ERROR ? 'unknown-outcome' : task.status;

/**
 * List tasks with authenticated requester scoping and stable cursor pagination.
 * Cursors are bound to the requester and filters; durable queries apply those
 * filters before pagination and order by updated_at/id descending.
 */
const listMemoryTaskPage = (request: A2ATaskPageRequest, normalizedRequest: A2ATaskPageRequest, requester: string, pageSize: number, cursor: A2ATaskPageCursor | null, statusAfter: string | null): A2ATaskPage => {
  const matching = [...memoryTasks.values()]
    .filter((task) => task.requesterAgentId === requester)
    .filter((task) => !request.contextId || (task.parentTaskId || task.id) === request.contextId)
    .filter((task) => !normalizedRequest.statuses || normalizedRequest.statuses.includes(filterStatus(task)))
    .filter((task) => !statusAfter || Date.parse(task.updatedAt) >= Date.parse(statusAfter))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
  const totalSize = matching.length;
  const afterCursor = cursor
    ? matching.filter((task) => task.updatedAt < cursor.updatedAt ||
        (task.updatedAt === cursor.updatedAt && task.id < cursor.id))
    : matching;
  const tasks = afterCursor.slice(0, pageSize);
  const hasMore = afterCursor.length > pageSize;
  return {
    tasks,
    nextPageToken: hasMore && tasks.length ? encodeA2ATaskPageCursor(tasks[tasks.length - 1], normalizedRequest) : '',
    pageSize,
    totalSize,
  };
};

const buildTaskPageFilters = (request: A2ATaskPageRequest, normalizedRequest: A2ATaskPageRequest, requester: string, statusAfter: string | null) => {
  const filters = ['requester_agent_id = $1'];
  const filterParams: unknown[] = [requester];
  if (request.contextId) {
    filterParams.push(request.contextId);
    filters.push(`COALESCE(parent_task_id, id) = $${filterParams.length}`);
  }
  if (normalizedRequest.statuses?.length) {
    filterParams.push(normalizedRequest.statuses, A2A_UNKNOWN_OUTCOME_ERROR);
    filters.push(`CASE WHEN status = 'blocked' AND error = $${filterParams.length} THEN 'unknown-outcome' ELSE status END
                  = ANY($${filterParams.length - 1}::text[])`);
  }
  if (statusAfter) {
    filterParams.push(statusAfter);
    filters.push(`updated_at >= $${filterParams.length}::timestamptz`);
  }

  return { filterSql: filters.join(' AND '), filterParams };
};

const countTaskPageRows = async (filterSql: string, filterParams: unknown[]): Promise<number> => {
  const countResult = await getPostgresPool().query(
    `SELECT COUNT(*)::bigint AS total_size FROM a2a_tasks WHERE ${filterSql}`,
    filterParams,
  );
  const totalSize = Number(countResult.rows[0]?.total_size ?? 0);
  if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
    throw new Error('A2A task count is outside the safe integer range.');
  }

  return totalSize;
};

const buildTaskPageQuery = (filterSql: string, filterParams: unknown[], pageSize: number, cursor: A2ATaskPageCursor | null) => {
  const pageParams = [...filterParams];
  let pageSql = `SELECT id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
                        attempts,max_attempts,result,error,evidence_id,created_at,updated_at
                 FROM a2a_tasks WHERE ${filterSql}`;
  if (cursor) {
    pageParams.push(cursor.updatedAt, cursor.id);
    pageSql += ` AND (updated_at, id) < ($${pageParams.length - 1}::timestamptz, $${pageParams.length})`;
  }
  pageParams.push(pageSize + 1);
  pageSql += ` ORDER BY updated_at DESC, id DESC LIMIT $${pageParams.length}`;
  return { pageSql, pageParams };
};

const nextTaskPageToken = (tasks: A2ATask[], hasMore: boolean, request: A2ATaskPageRequest): string =>
  hasMore && tasks.length ? encodeA2ATaskPageCursor(tasks[tasks.length - 1], request) : '';

const listPostgresTaskPage = async (request: A2ATaskPageRequest, normalizedRequest: A2ATaskPageRequest, requester: string, pageSize: number, cursor: A2ATaskPageCursor | null, statusAfter: string | null): Promise<A2ATaskPage> => {
  await initializeA2ARuntime();
  const { filterSql, filterParams } = buildTaskPageFilters(request, normalizedRequest, requester, statusAfter);
  const totalSize = await countTaskPageRows(filterSql, filterParams);
  const { pageSql, pageParams } = buildTaskPageQuery(filterSql, filterParams, pageSize, cursor);
  const pageResult = await getPostgresPool().query(pageSql, pageParams);
  const hasMore = pageResult.rows.length > pageSize;
  const tasks = pageResult.rows.slice(0, pageSize).map((row) => mapPersistedA2ATask(row));
  for (const task of tasks) memoryTasks.set(task.id, task);
  return {
    tasks,
    nextPageToken: nextTaskPageToken(tasks, hasMore, normalizedRequest),
    pageSize,
    totalSize,
  };
};

const normalizedRequesterId = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

const normalizedTaskStatuses = (statuses?: A2ATaskStatusFilter[]): A2ATaskStatusFilter[] | undefined =>
  statuses ? [...new Set(statuses)].sort((left, right) => left.localeCompare(right)) : undefined;

const normalizeTaskPageRequest = (request: A2ATaskPageRequest): A2ATaskPageRequest => {
  const requesterAgentId = normalizedRequesterId(request.requesterAgentId);
  if (!requesterAgentId) throw new Error('Authenticated requester identity is required.');
  return { ...request, requesterAgentId, pageSize: Math.max(1, Math.min(100, Math.floor(request.pageSize || 50))), statuses: normalizedTaskStatuses(request.statuses) };
};

const readTaskPageCursor = (request: A2ATaskPageRequest): A2ATaskPageCursor | null =>
  request.pageToken ? decodeA2ATaskPageCursor(request.pageToken, request) : null;

const readTaskStatusAfter = (request: A2ATaskPageRequest): string | null =>
  request.statusTimestampAfter ? new Date(request.statusTimestampAfter).toISOString() : null;

export const listA2ATaskPageForProtocol = async (request: A2ATaskPageRequest): Promise<A2ATaskPage> => {
  const normalizedRequest = normalizeTaskPageRequest(request);
  const { requesterAgentId: requester, pageSize } = normalizedRequest;
  const cursor = readTaskPageCursor(normalizedRequest);
  const statusAfter = readTaskStatusAfter(normalizedRequest);

  if (!process.env.DATABASE_URL) {
    return listMemoryTaskPage(request, normalizedRequest, requester, pageSize, cursor, statusAfter);
  }
  return await listPostgresTaskPage(request, normalizedRequest, requester, pageSize, cursor, statusAfter);
};

export async function getA2ATaskForProtocol(id: string): Promise<A2ATask | null> {
  if (!process.env.DATABASE_URL) return memoryTasks.get(id) || null;
  await initializeA2ARuntime();
  const result = await getPostgresPool().query(
    `SELECT id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
            attempts,max_attempts,result,error,evidence_id,created_at,updated_at
     FROM a2a_tasks WHERE id = $1 LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  if (!row) return null;
  const task = mapPersistedA2ATask(row);
  memoryTasks.set(task.id, task);
  return task;
}

/**
 * Retrieve a task with the requester predicate applied in SQL, preventing
 * cross-requester task existence checks from being performed by the protocol adapter.
 */
const validScopedTaskKey = (id: string, requester: string): boolean => Boolean(id && requester);

const getOwnedMemoryTask = (id: string, requester: string): A2ATask | null => {
  const task = memoryTasks.get(id);
  return task?.requesterAgentId === requester ? task : null;
};

export const getA2ATaskForRequesterProtocol = async (
  id: string,
  requesterAgentId: string,
): Promise<A2ATask | null> => {
  const requester = normalizedRequesterId(requesterAgentId);
  if (!validScopedTaskKey(id, requester)) return null;
  if (!process.env.DATABASE_URL) return getOwnedMemoryTask(id, requester);
  await initializeA2ARuntime();
  const result = await getPostgresPool().query(
    `SELECT id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
            attempts,max_attempts,result,error,evidence_id,created_at,updated_at
     FROM a2a_tasks WHERE id = $1 AND requester_agent_id = $2 LIMIT 1`,
    [id, requester],
  );
  const row = result.rows[0];
  if (!row) return null;
  const task = mapPersistedA2ATask(row);
  memoryTasks.set(task.id, task);
  return task;
};

/**
 * Atomically cancel only queued work owned by the authenticated requester.
 * A running task is deliberately left untouched because the current executor
 * has no provider cancellation signal; reporting it as canceled would be false.
 */
type A2ARuntimeCancelOutcome = { task: A2ATask; transitioned: boolean };

const cancelOwnedMemoryTask = (id: string, requester: string): A2ARuntimeCancelOutcome | null => {
  const task = getOwnedMemoryTask(id, requester);
  if (!task) return null;
  if (task.status !== 'queued' || task.attempts !== 0) return { task, transitioned: false };
  task.status = 'canceled';
  task.updatedAt = new Date().toISOString();
  persistTask(task);
  return { task, transitioned: true };
};

export const cancelA2ATaskForRequesterProtocol = async (
  id: string,
  requesterAgentId: string,
): Promise<A2ARuntimeCancelOutcome | null> => {
  const requester = normalizedRequesterId(requesterAgentId);
  if (!validScopedTaskKey(id, requester)) return null;

  if (!process.env.DATABASE_URL) return cancelOwnedMemoryTask(id, requester);

  await initializeA2ARuntime();
  const result = await getPostgresPool().query(
    `UPDATE a2a_tasks
       SET status = 'canceled', updated_at = NOW()
     WHERE id = $1 AND requester_agent_id = $2 AND status = 'queued' AND attempts = 0
     RETURNING id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
               attempts,max_attempts,result,error,evidence_id,created_at,updated_at`,
    [id, requester],
  );
  const row = result.rows[0];
  if (row) {
    const task = mapPersistedA2ATask(row);
    memoryTasks.set(task.id, task);
    return { task, transitioned: true };
  }

  // The requester-scoped fallback cannot attribute a concurrent writer's transition
  // to this call, even if it now observes a canceled task.
  const task = await getA2ATaskForRequesterProtocol(id, requester);
  return task ? { task, transitioned: false } : null;
};

export const createSignedHandoff = (task: A2ATask, toAgentId: string, payload: unknown, ttlSeconds = 300) => {
  if (!signingSecret()) throw new Error('A2A signing is not configured');
  const issuedAt = new Date();
  const unsigned: Omit<A2AHandoff, 'signature'> = {
    protocol: 'GLORIFIER-A2A-v1',
    version: '1',
    handoffId: `handoff-${crypto.randomUUID()}`,
    taskId: task.id,
    fromAgentId: task.requesterAgentId,
    toAgentId,
    capability: task.capability,
    objective: task.objective,
    payload,
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + ttlSeconds * 1000).toISOString(),
    nonce: crypto.randomBytes(18).toString('base64url'),
    signatureAlgorithm: 'HMAC-SHA256'
  };
  const handoff = { ...unsigned, signature: sign(unsigned) };
  persistHandoff(handoff);
  return handoff;
};

const signaturesMatch = (signature: string, expected: string): boolean => {
  const suppliedSignature = Buffer.from(signature);
  const expectedSignature = Buffer.from(expected);
  return suppliedSignature.length === expectedSignature.length && crypto.timingSafeEqual(suppliedSignature, expectedSignature);
};

export const verifySignedHandoff = (handoff: A2AHandoff) => {
  try {
    if (!signingSecret()) return { valid: false, reason: 'signing_not_configured' as const };
    if (new Date(handoff.expiresAt).getTime() <= Date.now()) return { valid: false, reason: 'expired' as const };
    const { signature, ...unsigned } = handoff;
    const expected = sign(unsigned);
    if (!signaturesMatch(signature, expected)) return { valid: false, reason: 'invalid_signature' as const };
    return { valid: true, reason: 'verified' as const };
  } catch {
    return { valid: false, reason: 'verification_error' as const };
  }
};

/**
 * An executor returns the provider's text and model, plus its completion evidence when known.
 * An `incomplete` completion carries only partial text: the task is never marked completed.
 */
export type A2AExecutorResult = {
  text: string;
  /** Display label for the model, e.g. `provider/model`; recorded as given. */
  model: string;
  /** The bare requested model id, when `model` is a label; served-model evidence compares against it. */
  requestedModel?: string;
  /** The model the provider reported; absent when unreported. */
  servedModel?: string;
  completion?: AICompletion;
  partialText?: string;
};

/**
 * The A2A executor result for one provider-registry execution: a completed response, or the
 * partial output of an incomplete one (never retried), with served-model evidence carried through.
 */
export function a2aExecutorResultFromRegistry(execution: {
  executionOutcome: string;
  response?: AIResponse;
  partialResponse?: AIResponse;
  completion?: AICompletion;
}): A2AExecutorResult | null {
  const evidenceOf = (response: AIResponse) => ({
    model: `${response.provider}/${response.model}`,
    requestedModel: response.model,
    ...(response.servedModel !== undefined ? { servedModel: response.servedModel } : {}),
  });
  if (execution.executionOutcome === 'incomplete' && execution.partialResponse) {
    return {
      text: '',
      ...evidenceOf(execution.partialResponse),
      partialText: execution.partialResponse.text,
      completion: execution.completion,
    };
  }
  if (!execution.response?.text?.trim()) return null;
  return { text: execution.response.text, ...evidenceOf(execution.response), completion: execution.response.completion };
}
type A2AExecutor = (prompt: string, options?: Record<string, unknown>) => Promise<A2AExecutorResult | null>;
type ExecutionClaim = { claimed: true; task: A2ATask } | { claimed: false; task: A2ATask };

const markTaskRunning = (task: A2ATask, updatedAt: string, attempts = 1): void => {
  task.status = 'running';
  task.attempts = attempts;
  task.updatedAt = updatedAt;
  memoryTasks.set(task.id, task);
};

const claimMemoryExecution = (task: A2ATask): ExecutionClaim => {
  const current = memoryTasks.get(task.id);
  if (!current || current.requesterAgentId !== task.requesterAgentId) {
    throw new Error('A2A task admission could not be confirmed for requester.');
  }
  if (current.status !== 'queued' || current.attempts !== 0) return { claimed: false, task: current };
  markTaskRunning(current, new Date().toISOString());
  return { claimed: true, task: current };
};

const claimQueuedPostgresTask = (task: A2ATask) => getPostgresPool().query(
  `UPDATE a2a_tasks
      SET status = 'running', attempts = 1, updated_at = NOW()
    WHERE id = $1 AND requester_agent_id = $2 AND status = 'queued' AND attempts = 0
    RETURNING id,parent_task_id,requester_agent_id,target_agent_id,capability,objective,input,status,
              attempts,max_attempts,result,error,evidence_id,created_at,updated_at`,
  [task.id, task.requesterAgentId],
);

const confirmPostgresClaim = (task: A2ATask, row: Record<string, unknown>): ExecutionClaim => {
  const durable = mapPersistedA2ATask(row);
  if (durable.id !== task.id || durable.requesterAgentId !== task.requesterAgentId ||
      durable.status !== 'running' || durable.attempts !== 1) {
    throw new Error('A2A claimed row does not match the requested execution.');
  }
  // Dispatch only the database-authorized task, not stale caller input.
  memoryTasks.set(durable.id, durable);
  return { claimed: true, task: durable };
};

const claimPostgresExecution = async (task: A2ATask): Promise<ExecutionClaim> => {
  await initializeA2ARuntime();
  const claim = await claimQueuedPostgresTask(task);
  if (claim.rows.length) return confirmPostgresClaim(task, claim.rows[0]);
  const current = await getA2ATaskForRequesterProtocol(task.id, task.requesterAgentId);
  if (current) return { claimed: false, task: current };

  // Legacy in-process creation may still be inserting. Only reinsert our
  // own queued cache record; the insert cannot overwrite any durable state.
  const cached = getOwnedMemoryTask(task.id, task.requesterAgentId);
  if (cached?.status === 'queued' && cached.attempts === 0) {
    await persistTaskDurably(cached);
    const retry = await claimQueuedPostgresTask(task);
    if (retry.rows.length) return confirmPostgresClaim(task, retry.rows[0]);
    const readback = await getA2ATaskForRequesterProtocol(task.id, task.requesterAgentId);
    if (readback) return { claimed: false, task: readback };
  }
  throw new Error('A2A task admission could not be confirmed for requester.');
};

const selectExecutionAgents = (task: A2ATask): string[] => {
  const route = routeAgentCapability(task.capability);
  if (task.targetAgentId) return [task.targetAgentId];
  return route.specialists.length ? route.specialists : ['ai-ceo'];
};

const commitExecutionTransition = async (
  current: A2ATask, next: A2ATask,
): Promise<A2ATask> => {
  if (current.id !== next.id || current.requesterAgentId !== next.requesterAgentId) {
    throw new Error('A2A transition cannot change task identity.');
  }
  if (process.env.DATABASE_URL) {
    // Status and attempt together identify the exact execution phase, not the
    // freshness of a caller's clock. Never use a task upsert as a state write.
    const written = await getPostgresPool().query(
      `UPDATE a2a_tasks
          SET status = $5, attempts = $6, result = $7, error = $8, evidence_id = $9, updated_at = $10
        WHERE id = $1 AND requester_agent_id = $2 AND status = $3 AND attempts = $4
        RETURNING id`,
      [current.id, current.requesterAgentId, current.status, current.attempts, next.status, next.attempts,
        next.result ?? null, next.error ?? null, next.evidenceId ?? null, next.updatedAt],
    );
    if (written.rows.length !== 1 || written.rows[0].id !== current.id) {
      throw new Error('A2A transition fence could not be confirmed; execution must not be replayed.');
    }
  }
  Object.assign(current, next);
  memoryTasks.set(current.id, current);
  return current;
};

const beginRetryAttempt = async (task: A2ATask, attempt: number): Promise<void> => {
  if (attempt === 1) return;
  if (task.status !== 'degraded' || task.attempts + 1 !== attempt) {
    throw new Error('A2A retry requires a confirmed preceding attempt.');
  }
  await commitExecutionTransition(task, {
    ...task, status: 'running', attempts: attempt, updatedAt: new Date().toISOString(),
    result: undefined, error: undefined, evidenceId: undefined,
  });
};

const buildExecutionPrompt = (task: A2ATask, target: string): string => [
  'You are an authorized GLORIFIER A2A specialist.',
  `Agent identity: ${target}`,
  `Capability: ${task.capability}`,
  `Objective: ${task.objective}`,
  task.input ? `Input: ${JSON.stringify(task.input)}` : '',
  'Return an evidence-aware artifact. Never claim an external action happened unless external evidence proves it.',
  'Explicitly distinguish observation, inference, proposed action, and verification.'
].filter(Boolean).join('\n');

const runProviderAttempt = async (task: A2ATask, target: string, executor: A2AExecutor): Promise<A2ATask> => {
  const handoff = createSignedHandoff(task, target, task.input);
  const verified = verifySignedHandoff(handoff);
  if (!verified.valid) throw new Error(`Handoff rejected: ${verified.reason}`);
  await persistHandoffDurably(handoff);
  let result: A2AExecutorResult | null;
  try {
    result = await executor(buildExecutionPrompt(task, target), { taskId: task.id, agentId: target, capability: task.capability });
  } catch (error) {
    if (!isIncompleteProviderResponseError(error)) throw error;
    // A typed early stop thrown by an executor is the same final outcome as an incomplete
    // result: keep its partial output and evidence instead of entering the retry loop.
    result = {
      text: '',
      model: `${error.provider}:${error.model}`,
      requestedModel: error.model,
      ...(error.servedModel !== undefined ? { servedModel: error.servedModel } : {}),
      partialText: error.partialText,
      completion: error.completion,
    };
  }
  if (!result) throw new Error('No configured provider available for this agent task');
  if (result.completion && result.completion.status !== 'complete') {
    // A provider-backed result must prove a normal stop before it can complete a task, issue
    // evidence or feed a handoff. Inference already ran, so this attempt is final: keep the
    // output and termination evidence, never report success, and never retry.
    const incomplete = result.completion.status === 'incomplete';
    return {
      ...task,
      status: 'failed',
      result: {
        agentId: target,
        model: result.model,
        ...(incomplete
          ? { partialArtifact: result.partialText ?? result.text }
          : { unverifiedArtifact: result.partialText ?? result.text }),
        ...completionEvidence(result.completion),
        ...servedModelEvidence(result.requestedModel ?? result.model, result.servedModel),
        handoffId: handoff.handoffId,
      },
      error: incomplete
        ? `Provider response was incomplete (${describeCompletion(result.completion)}); partial output preserved; not retried.`
        : `Provider did not report a normal stop (${describeCompletion(result.completion)}); the result was not accepted as complete; not retried.`,
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    ...task,
    status: 'completed',
    result: {
      agentId: target,
      model: result.model,
      artifact: result.text,
      handoffId: handoff.handoffId,
      ...(result.completion
        ? { ...completionEvidence(result.completion), ...servedModelEvidence(result.requestedModel ?? result.model, result.servedModel) }
        : {}),
    },
    evidenceId: `a2a-evidence-${crypto.randomUUID()}`,
    error: undefined,
    updatedAt: new Date().toISOString(),
  };
};

const recordProviderFailure = async (
  task: A2ATask, terminal: boolean, error: unknown,
): Promise<void> => {
  await commitExecutionTransition(task, {
    ...task,
    status: terminal ? 'failed' : 'degraded',
    error: error instanceof Error ? error.message : String(error),
    result: undefined,
    evidenceId: undefined,
    updatedAt: new Date().toISOString(),
  });
};

/**
 * Do not convert an unknown external outcome to a provider failure eligible for
 * retry. Reuse the existing claimed task row as the reconciliation fence.
 */
const quarantineAmbiguousExecution = async (task: A2ATask): Promise<A2ATask> => {
  const reason = A2A_UNKNOWN_OUTCOME_ERROR;
  const updatedAt = new Date().toISOString();
  if (process.env.DATABASE_URL) {
    const written = await getPostgresPool().query(
      `UPDATE a2a_tasks
          SET status = 'blocked', result = NULL, error = $4, evidence_id = NULL, updated_at = $5
        WHERE id = $1 AND requester_agent_id = $2 AND status = 'running' AND attempts = $3
        RETURNING id`,
      [task.id, task.requesterAgentId, task.attempts, reason, updatedAt],
    );
    // Lost fence means the task is no longer ours to mutate or re-dispatch.
    if (written.rows.length !== 1 || written.rows[0].id !== task.id) {
      throw new Error('A2A reconciliation fence could not be confirmed; execution must not be replayed.');
    }
  }
  Object.assign(task, { status: 'blocked', result: undefined, error: reason, evidenceId: undefined, updatedAt });
  memoryTasks.set(task.id, task);
  return task;
};

const executeClaimedTask = async (task: A2ATask, executor: A2AExecutor): Promise<A2ATask> => {
  if (!signingSecret()) {
    // A missing signing secret is a configuration fault, not a provider failure: no attempt
    // can produce a signed hand-off, so fail once instead of burning every retry.
    await recordProviderFailure(task, true, new Error('A2A signing is not configured'));
    return task;
  }
  const candidates = selectExecutionAgents(task);
  for (let attempt = 1; attempt <= task.maxAttempts; attempt += 1) {
    await beginRetryAttempt(task, attempt);
    const target = candidates[(attempt - 1) % candidates.length];
    let completedTask: A2ATask;
    try {
      completedTask = await runProviderAttempt(task, target, executor);
    } catch (error) {
      if (error instanceof AmbiguousProviderExecutionError) return quarantineAmbiguousExecution(task);
      await recordProviderFailure(task, attempt === task.maxAttempts, error);
      continue;
    }
    // Any returned attempt is final, including a failed incomplete one: inference already
    // ran, so it is committed and never retried.
    return commitExecutionTransition(task, completedTask);
  }
  return task;
};

export const executeA2ATask = async (task: A2ATask, executor: A2AExecutor): Promise<A2ATask> => {
  if (task.status !== 'queued') return task;
  const claim = process.env.DATABASE_URL ? await claimPostgresExecution(task) : claimMemoryExecution(task);
  if (!claim.claimed) return claim.task;
  try {
    return await executeClaimedTask(claim.task, executor);
  } finally {
    // Preserve the legacy caller's observed state without sharing its mutable
    // payload with the provider dispatch or the in-flight execution snapshot.
    if (task !== claim.task) Object.assign(task, structuredClone(claim.task));
  }
};

/** Far above a model call of seconds to minutes; every new attempt starts it again. A slower call loses its answer, but nothing runs twice. */
const INTERRUPTED_AFTER_MINUTES = 60;

/**
 * Give a task an end when the server process that worked on it is gone; nothing else ever would.
 * Cut off during a provider call, it may have run, so its outcome is recorded as unknown. Cut off
 * between two attempts, it keeps the known error of the last one. Neither is run again, and a
 * process that was only slow loses the transition fence, so its late answer changes nothing.
 */
export async function recoverInterruptedA2ATasks(): Promise<number> {
  if (!process.env.DATABASE_URL) return 0;
  await initializeA2ARuntime();
  const { rowCount } = await getPostgresPool().query(
    `UPDATE a2a_tasks
        SET status = CASE status WHEN 'running' THEN 'blocked' ELSE 'failed' END,
            error = CASE status WHEN 'running' THEN $1 ELSE error END, updated_at = NOW()
      WHERE status IN ('running', 'degraded') AND updated_at < NOW() - $2::int * INTERVAL '1 minute'`,
    [A2A_UNKNOWN_OUTCOME_ERROR, INTERRUPTED_AFTER_MINUTES],
  );
  if (rowCount) console.warn(`[A2A] ${rowCount} interrupted task(s) closed; none of them is run again.`);
  return rowCount ?? 0;
}

const readExecutionResult = (result: unknown): { agentId?: string; handoffId?: string } => {
  if (!result || typeof result !== 'object') return {};
  const fields = result as Record<string, unknown>;
  return {
    ...(typeof fields.agentId === 'string' ? { agentId: fields.agentId } : {}),
    ...(typeof fields.handoffId === 'string' ? { handoffId: fields.handoffId } : {}),
  };
};

export const runA2AE2ETest = async (
  executor: A2AExecutor,
) => {
  const startedAt = new Date().toISOString();
  const root = createA2ATask({
    requesterAgentId: 'ai-ceo',
    capability: 'research',
    objective: 'Produce a compact factual research artifact for A2A handoff verification.',
    input: { test: true, scope: 'GLORIFIER A2A runtime' },
    maxAttempts: 2
  });
  const first = await executeA2ATask(root, executor);
  if (first.status !== 'completed') {
    return { ok: false, status: 'degraded', startedAt, completedAt: new Date().toISOString(), stage: 'first-agent', task: first,
      evidenceRule: 'No successful external inference means no successful E2E verification.' };
  }

  const firstResult = readExecutionResult(first.result);
  const second = createA2ATask({
    requesterAgentId: firstResult.agentId || 'research-agent',
    capability: 'synthesis',
    objective: 'Synthesize the preceding agent artifact and preserve its evidence boundary.',
    input: { previousTaskId: first.id, previousArtifact: first.result },
    parentTaskId: first.id,
    maxAttempts: 2
  });
  const secondResult = await executeA2ATask(second, executor);
  return {
    ok: secondResult.status === 'completed',
    status: secondResult.status === 'completed' ? 'verified-runtime-path' : 'degraded',
    startedAt,
    completedAt: new Date().toISOString(),
    stages: [first, secondResult],
    verification: {
      identity: Boolean(first.requesterAgentId && second.requesterAgentId),
      capabilityDiscovery: Boolean(routeAgentCapability('research').specialists.length),
      signedHandoff: Boolean(firstResult.handoffId),
      taskLifecycle: ['queued','running',first.status,secondResult.status],
      externalInferenceEvidence: secondResult.status === 'completed',
      economicTruth: 'No revenue is inferred or created by this test.'
    }
  };
};
