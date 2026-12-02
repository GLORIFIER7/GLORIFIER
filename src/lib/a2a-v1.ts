import type { A2ATask } from './a2a-runtime';
import { classifyA2APartMedia } from './a2a-message-media.ts';

export const A2A_PROTOCOL_VERSION = '1.0' as const;

/** Accept patch releases within the advertised Major.Minor A2A protocol. */
export function isCompatibleA2AProtocolVersion(requestedVersion?: string): boolean {
  const version = (requestedVersion || '0.3').trim();
  if (version.length > 32) return false;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(version);
  return Boolean(match && `${match[1]}.${match[2]}` === A2A_PROTOCOL_VERSION);
}

/** A caller-provided approval value is meaningful only with verified owner identity. */
export function isAuthorizedA2AExecution(authenticatedOwner: boolean, approval: unknown): boolean {
  return authenticatedOwner && approval === 'approved';
}
export const A2A_JSONRPC_PATH = '/api/a2a/v1' as const;
export const A2A_AGENT_CARD_PATH = '/.well-known/agent-card.json' as const;
export const A2A_OAUTH_METADATA_PATH = '/.well-known/oauth-authorization-server' as const;
export const A2A_OAUTH_TOKEN_PATH = '/api/a2a/oauth/token' as const;
export const A2A_OAUTH_REGISTRATION_PATH = '/api/a2a/oauth/register' as const;
export const A2A_MACHINE_SCOPE = 'a2a:tasks' as const;
export const A2A_MAX_MESSAGE_TEXT_CHARS = 20_000;

export interface A2AAgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface A2AAgentCard {
  name: string;
  description: string;
  supportedInterfaces: Array<{
    url: string;
    protocolBinding: 'JSONRPC';
    protocolVersion: typeof A2A_PROTOCOL_VERSION;
  }>;
  provider: { organization: string; url: string };
  version: string;
  capabilities: {
    streaming: false;
    pushNotifications: false;
    extendedAgentCard: false;
  };
  securitySchemes: {
    bearer: {
      httpAuthSecurityScheme: {
        scheme: 'Bearer';
        bearerFormat?: string;
        description: string;
      };
    };
    oauth2?: {
      oauth2SecurityScheme: {
        description: string;
        flows: { clientCredentials: { tokenUrl: string; scopes: Record<string, string> } };
        oauth2MetadataUrl: string;
      };
    };
  };
  securityRequirements: Array<{ schemes: Record<string, { list: string[] }> }>;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2AAgentSkill[];
}

export type A2ATaskLike = Pick<
  A2ATask,
  'id' | 'parentTaskId' | 'requesterAgentId' | 'capability' | 'objective' | 'status' | 'updatedAt' | 'result' | 'error' | 'evidenceId'
>;

export interface A2ACreateTaskInput {
  requesterAgentId: string;
  capability: string;
  objective: string;
  input: unknown;
  parentTaskId?: string;
  /** Replay key: the same requester and key must resolve to the same task. */
  idempotencyKey?: string;
}

export interface A2AListTasksInput {
  pageSize: number;
  pageToken?: string;
  contextId?: string;
  statuses?: A2ATaskLike['status'][];
  statusTimestampAfter?: string;
}

export interface A2ATaskListPage {
  tasks: A2ATaskLike[];
  nextPageToken: string;
  pageSize: number;
  totalSize: number;
}

export interface A2ADirectMessage {
  messageId: string;
  role: 'ROLE_AGENT';
  parts: Array<{ text: string; mediaType: 'text/plain' }>;
}

export interface A2AJsonRpcDependencies {
  requesterAgentId: string;
  /** Optional trusted adapter summary for a single validated data part; the full part remains in task input. */
  describeSingleDataPart?(data: unknown): string | undefined;
  /** Optional trusted adapter for direct replies to validated new messages. */
  createDirectMessage?(input: A2ACreateTaskInput): A2ADirectMessage | null | Promise<A2ADirectMessage | null>;
  createTask(input: A2ACreateTaskInput): A2ATaskLike | Promise<A2ATaskLike>;
  getTask(id: string): A2ATaskLike | null | Promise<A2ATaskLike | null>;
  /** Requester-scoped replay lookup; the create/upsert remains responsible for payload fingerprint validation. */
  getTaskForIdempotencyKey?(key: string, requesterAgentId: string): A2ATaskLike | null | Promise<A2ATaskLike | null>;
  listTasks(input: A2AListTasksInput): A2ATaskListPage | Promise<A2ATaskListPage>;
  /** Atomic cancellation scoped to the authenticated requester. Running tasks must be returned unchanged. */
  cancelTask?(id: string, requesterAgentId: string): A2ATaskLike | null | Promise<A2ATaskLike | null>;
}

export interface A2AJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isJsonValue = (value: unknown): boolean => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (isRecord(value)) return Object.values(value).every(isJsonValue);
  return false;
};

const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

/** Validate a public A2A origin (HTTPS, or HTTP on loopback) and return its normalized origin. */
export function validatedA2AOrigin(publicBaseUrl: string): string {
  try {
    const parsed = new URL(publicBaseUrl);
    const localHttp = parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !localHttp) {
      throw new Error('A2A public origin must use HTTPS (HTTP is allowed only for loopback development).');
    }
    if (parsed.username || parsed.password) {
      throw new Error('A2A public origin must not contain credentials.');
    }
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('A2A public URL must be an origin without a path, query, or fragment.');
    }
    return parsed.origin;
  } catch (error) {
    if (error instanceof Error && /A2A public/.test(error.message)) throw error;
    throw new Error('A2A public origin is invalid.');
  }
}

/** RFC 8414 authorization server metadata for self-service A2A machine clients. */
export function buildA2AOAuthMetadata(publicBaseUrl: string) {
  const origin = validatedA2AOrigin(publicBaseUrl);
  return {
    issuer: origin,
    token_endpoint: new URL(A2A_OAUTH_TOKEN_PATH, origin).toString(),
    registration_endpoint: new URL(A2A_OAUTH_REGISTRATION_PATH, origin).toString(),
    grant_types_supported: ['client_credentials'],
    response_types_supported: [] as string[],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    scopes_supported: [A2A_MACHINE_SCOPE],
  };
}

export function buildA2AAgentCard(publicBaseUrl: string, agentVersion = '0.2.1', advertiseMachineAuth = false): A2AAgentCard {
  const origin = validatedA2AOrigin(publicBaseUrl);

  return {
    name: 'GLORIFIER Services',
    description: 'Governed AI task intake and orchestration. Requests submitted through this interface are recorded for human-owner review; no task executes solely because it was submitted.',
    supportedInterfaces: [{
      url: new URL(A2A_JSONRPC_PATH, origin).toString(),
      protocolBinding: 'JSONRPC',
      protocolVersion: A2A_PROTOCOL_VERSION,
    }],
    provider: {
      organization: 'GLORIFIER Services',
      url: origin,
    },
    version: agentVersion,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
    },
    securitySchemes: {
      bearer: {
        httpAuthSecurityScheme: {
          scheme: 'Bearer',
          description: 'A GLORIFIER authenticated identity token is required for task submission, continuation, retrieval, and listing.',
        },
      },
      ...(advertiseMachineAuth ? { oauth2: {
        oauth2SecurityScheme: {
          description: 'Agents can self-register (RFC 7591) at the metadata registration_endpoint and use the client credentials grant; no human setup is required. Machine tokens are limited to requester-scoped task intake, and tasks still await human-owner approval.',
          flows: {
            clientCredentials: {
              tokenUrl: new URL(A2A_OAUTH_TOKEN_PATH, origin).toString(),
              scopes: { [A2A_MACHINE_SCOPE]: 'Submit, read, list and cancel your own A2A tasks.' },
            },
          },
          oauth2MetadataUrl: new URL(A2A_OAUTH_METADATA_PATH, origin).toString(),
        },
      } } : {}),
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }, ...(advertiseMachineAuth ? [{ schemes: { oauth2: { list: [A2A_MACHINE_SCOPE] } } }] : [])],
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['application/json'],
    skills: [{
      id: 'governed-task-intake',
      name: 'Governed task intake',
      description: 'Accepts a new text or structured-data task request, records it in the GLORIFIER task queue, and returns its task identifier. Every newly submitted task remains pending human-owner approval before execution. Nonterminal task continuation is supported within the authenticated requester context. Streaming and push notifications are not supported by this interface.',
      tags: ['task-intake', 'human-approval', 'governance', 'task-status'],
      examples: ['Submit a proposal for human-owner review.'],
      inputModes: ['text/plain', 'application/json'],
      outputModes: ['application/json'],
    }],
  };
}

function statusFor(task: A2ATaskLike): {
  state: 'TASK_STATE_SUBMITTED' | 'TASK_STATE_WORKING' | 'TASK_STATE_COMPLETED' | 'TASK_STATE_FAILED' | 'TASK_STATE_REJECTED' | 'TASK_STATE_CANCELED';
  message: string;
} {
  switch (task.status) {
    case 'queued':
      return {
        state: 'TASK_STATE_SUBMITTED',
        message: 'Request received and queued. Human approval by the GLORIFIER owner is required before task execution.',
      };
    case 'running':
    case 'degraded':
      return { state: 'TASK_STATE_WORKING', message: 'The task is being processed by the governed execution plane.' };
    case 'completed':
      return { state: 'TASK_STATE_COMPLETED', message: 'The task completed. Any available result is included as an artifact.' };
    case 'failed':
      return { state: 'TASK_STATE_FAILED', message: 'The task failed.' };
    case 'blocked':
      return { state: 'TASK_STATE_REJECTED', message: 'The task was blocked by GLORIFIER governance.' };
    case 'canceled':
      return { state: 'TASK_STATE_CANCELED', message: 'The task was canceled before execution.' };
  }
}

export function toA2ATask(task: A2ATaskLike, includeArtifacts = true) {
  const mapped = statusFor(task);
  const artifacts = !includeArtifacts || task.result === undefined || task.result === null ? [] : [{
    artifactId: task.evidenceId || `artifact-${task.id}`,
    name: 'GLORIFIER task result',
    parts: [{
      text: typeof task.result === 'string' ? task.result : JSON.stringify(task.result),
      mediaType: typeof task.result === 'string' ? 'text/plain' : 'application/json',
    }],
  }];

  return {
    id: task.id,
    contextId: task.parentTaskId || task.id,
    status: {
      state: mapped.state,
      message: {
        messageId: `status-${task.id}`,
        role: 'ROLE_AGENT',
        contextId: task.parentTaskId || task.id,
        taskId: task.id,
        parts: [{ text: mapped.message, mediaType: 'text/plain' }],
      },
      timestamp: task.updatedAt,
    },
    artifacts,
  };
}

function rpcError(id: string | number | null, code: number, message: string): A2AJsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function rpcResult(id: string | number, result: unknown): A2AJsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function messageText(message: JsonRecord, describeSingleDataPart?: A2AJsonRpcDependencies['describeSingleDataPart']): {
  text: string;
  normalizedParts: Array<{ text?: string; data?: unknown; mediaType?: string; metadata?: JsonRecord }>;
  messageId: string;
  taskId?: string;
  contextId?: string;
} | { unsupportedMedia: true } | null {
  if (message.role !== 'ROLE_USER' || typeof message.messageId !== 'string' ||
      !message.messageId.trim() || message.messageId.length > 256) return null;
  if (hasOwn(message, 'taskId') && (typeof message.taskId !== 'string' || !message.taskId.trim())) return null;
  if (hasOwn(message, 'contextId') && (typeof message.contextId !== 'string' || !message.contextId.trim())) return null;
  if (!Array.isArray(message.parts) || message.parts.length < 1 || message.parts.length > 20) return null;

  const normalizedParts: Array<{ text?: string; data?: unknown; mediaType?: string; metadata?: JsonRecord }> = [];
  const textParts: string[] = [];
  let unsupportedMedia = false;
  for (const part of message.parts) {
    if (!isRecord(part)) return null;
    // Validate every part before reporting unsupported media; malformed mixed
    // messages must not be mistaken for well-formed unsupported content.
    const classification = classifyA2APartMedia(part);
    if (classification === 'malformed' || (hasOwn(part, 'data') && !isJsonValue(part.data))) return null;
    if (classification === 'unsupported') {
      unsupportedMedia = true;
      continue;
    }
    const optionalPartFields = {
      ...(typeof part.mediaType === 'string' ? { mediaType: part.mediaType } : {}),
      ...(isRecord(part.metadata) ? { metadata: part.metadata } : {}),
    };
    if (hasOwn(part, 'text')) {
      if (typeof part.text !== 'string') return null;
      normalizedParts.push({ text: part.text, ...optionalPartFields });
      textParts.push(part.text);
      continue;
    }
    if (hasOwn(part, 'data')) {
      let serialized: string | undefined;
      try {
        serialized = (message.parts.length === 1 ? describeSingleDataPart?.(part.data) : undefined) ?? JSON.stringify(part.data);
      } catch {
        return null;
      }
      if (typeof serialized !== 'string') return null;
      normalizedParts.push({ data: part.data, ...optionalPartFields });
      textParts.push(serialized);
      continue;
    }
    // Raw file bytes and URL parts are not advertised by this first binding.
    return null;
  }

  const text = textParts.join('\n');
  if (text.length > A2A_MAX_MESSAGE_TEXT_CHARS) return null;
  if (unsupportedMedia) return { unsupportedMedia: true };
  if (!text.trim()) return null;
  return {
    text,
    normalizedParts,
    messageId: message.messageId,
    ...(typeof message.taskId === 'string' ? { taskId: message.taskId } : {}),
    ...(typeof message.contextId === 'string' ? { contextId: message.contextId } : {}),
  };
}

const validateSendConfiguration = (id: string | number, params: JsonRecord): A2AJsonRpcResponse | undefined => {
  if (hasOwn(params, 'configuration') &&
      (!isRecord(params.configuration) ||
        (hasOwn(params.configuration, 'returnImmediately') &&
          typeof params.configuration.returnImmediately !== 'boolean'))) {
    return rpcError(id, -32602, 'Invalid SendMessage configuration');
  }
  if (isRecord(params.configuration) && hasOwn(params.configuration, 'taskPushNotificationConfig')) {
    return rpcError(id, -32003, 'Push notifications are not supported by this agent.');
  }
  return undefined;
};

const resolveMessageContext = async (
  dependencies: A2AJsonRpcDependencies,
  id: string | number,
  parsed: { taskId?: string; contextId?: string; messageId: string },
  referenceTaskId: string | undefined,
): Promise<{ parentTaskId: string | undefined } | { response: A2AJsonRpcResponse }> => {
  let parentTaskId: string | undefined;
  if (referenceTaskId) {
    const existing = await dependencies.getTask(referenceTaskId);
    if (!existing || existing.requesterAgentId !== dependencies.requesterAgentId) {
      return { response: rpcError(id, -32001, 'Task not found.') };
    }
    const contextId = existing.parentTaskId || existing.id;
    if (parsed.contextId && parsed.contextId !== contextId) {
      return { response: rpcError(id, -32001, 'Task not found.') };
    }
    if (['completed', 'failed', 'blocked', 'canceled'].includes(existing.status)) {
      const replay = dependencies.getTaskForIdempotencyKey
        ? await dependencies.getTaskForIdempotencyKey(parsed.messageId, dependencies.requesterAgentId)
        : null;
      if (!replay || replay.requesterAgentId !== dependencies.requesterAgentId) {
        return { response: rpcError(id, -32004, 'A task in a terminal state cannot accept additional messages.') };
      }
      // A matching key is only permission to attempt an exact replay.
      // createTask performs the atomic stored-fingerprint comparison and
      // rejects a reused key carrying different message content.
    }
    parentTaskId = contextId;
  }

  return { parentTaskId };
};

const handleSendMessage = async (dependencies: A2AJsonRpcDependencies, id: string | number, params: JsonRecord): Promise<A2AJsonRpcResponse> => {
  if (!isRecord(params.message)) return rpcError(id, -32602, 'Invalid params: message is required.');
  const configurationError = validateSendConfiguration(id, params);
  if (configurationError) return configurationError;
  const parsed = messageText(params.message, dependencies.describeSingleDataPart);
  if (!parsed) {
    return rpcError(
      id,
      -32602,
      'Invalid message. Submit a user message with text or JSON data parts and at most 20,000 characters.',
    );
  }
  if (!dependencies.requesterAgentId.trim()) {
    return rpcError(id, -32603, 'Authenticated requester identity is unavailable.');
  }
  if ('unsupportedMedia' in parsed) {
    return rpcError(id, -32005, 'Message media type is not supported.');
  }

  try {
    const referenceTaskId = parsed.taskId || parsed.contextId;
    const context = await resolveMessageContext(dependencies, id, parsed, referenceTaskId);
    if ('response' in context) return context.response;
    const { parentTaskId } = context;

    const taskInput: A2ACreateTaskInput = {
      requesterAgentId: dependencies.requesterAgentId,
      capability: 'a2a-message-intake',
      objective: parsed.text,
      input: {
        messageId: params.message.messageId,
        parts: parsed.normalizedParts,
      },
      idempotencyKey: parsed.messageId,
      ...(parentTaskId ? { parentTaskId } : {}),
    };
    if (!referenceTaskId && dependencies.createDirectMessage) {
      const direct = await dependencies.createDirectMessage(taskInput);
      if (direct) return rpcResult(id, { message: direct });
    }
    const task = await dependencies.createTask(taskInput);
    return rpcResult(id, { task: toA2ATask(task) });
  } catch (error) {
    if (error instanceof Error && error.name === 'A2AIdempotencyConflictError') {
      return rpcError(id, -32602, 'messageId was already used with different content.');
    }
    // Record a safe diagnostic without exposing submitted message content,
    // database URLs, credentials, or provider details to the client.
    console.warn('[A2A] Durable task creation failed.', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return rpcError(id, -32603, 'The task could not be recorded.');
  }
};

const validateListFilters = (id: string | number, params: JsonRecord): A2AJsonRpcResponse | undefined => {
  if (params.pageToken !== undefined &&
      (typeof params.pageToken !== 'string' || params.pageToken.length > 2048)) {
    return rpcError(id, -32602, 'pageToken must be a string no longer than 2,048 characters.');
  }
  if (params.contextId !== undefined &&
      (typeof params.contextId !== 'string' || !params.contextId.trim() || params.contextId.length > 256)) {
    return rpcError(id, -32602, 'contextId must be a non-empty string no longer than 256 characters.');
  }
  if (params.statusTimestampAfter !== undefined &&
      (typeof params.statusTimestampAfter !== 'string' ||
       !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(params.statusTimestampAfter) ||
       !Number.isFinite(Date.parse(params.statusTimestampAfter)))) {
    return rpcError(id, -32602, 'statusTimestampAfter must be a valid RFC 3339 timestamp.');
  }

  return undefined;
};

const handleListTasks = async (dependencies: A2AJsonRpcDependencies, id: string | number, params: JsonRecord): Promise<A2AJsonRpcResponse> => {
  if (!dependencies.requesterAgentId.trim()) {
    return rpcError(id, -32603, 'Authenticated requester identity is unavailable.');
  }
  const pageSizeValue = params.pageSize === undefined ? 50 : params.pageSize;
  if (!Number.isInteger(pageSizeValue) || (pageSizeValue as number) < 1 || (pageSizeValue as number) > 100) {
    return rpcError(id, -32602, 'pageSize must be an integer from 1 through 100.');
  }
  const filterError = validateListFilters(id, params);
  if (filterError) return filterError;

  const statusMap: Record<string, A2ATaskLike['status'][]> = {
    TASK_STATE_SUBMITTED: ['queued'],
    TASK_STATE_WORKING: ['running', 'degraded'],
    TASK_STATE_COMPLETED: ['completed'],
    TASK_STATE_FAILED: ['failed'],
    TASK_STATE_REJECTED: ['blocked'],
    TASK_STATE_CANCELED: ['canceled'],
  };
  let statuses: A2ATaskLike['status'][] | undefined;
  if (params.status !== undefined) {
    if (typeof params.status !== 'string' || !hasOwn(statusMap, params.status)) {
      return rpcError(id, -32602, 'status is not a supported A2A task state.');
    }
    statuses = statusMap[params.status];
  }

  try {
    const page = await dependencies.listTasks({
      pageSize: pageSizeValue as number,
      ...(typeof params.pageToken === 'string' ? { pageToken: params.pageToken } : {}),
      ...(typeof params.contextId === 'string' ? { contextId: params.contextId } : {}),
      ...(statuses ? { statuses } : {}),
      ...(typeof params.statusTimestampAfter === 'string' ? { statusTimestampAfter: params.statusTimestampAfter } : {}),
    });
    return rpcResult(id, {
      tasks: page.tasks.map((task) => toA2ATask(task, params.includeArtifacts === true)),
      nextPageToken: page.nextPageToken,
      pageSize: page.pageSize,
      totalSize: page.totalSize,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'A2AInvalidPageTokenError') {
      return rpcError(id, -32602, 'The task page token or filter is invalid.');
    }
    return rpcError(id, -32603, 'Task listing is temporarily unavailable.');
  }
};

const handleCancelTask = async (dependencies: A2AJsonRpcDependencies, id: string | number, params: JsonRecord): Promise<A2AJsonRpcResponse> => {
  const taskId = params.id;
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return rpcError(id, -32602, 'Invalid params: task id is required.');
  }
  if (!dependencies.requesterAgentId.trim()) {
    return rpcError(id, -32603, 'Authenticated requester identity is unavailable.');
  }
  if (!dependencies.cancelTask) {
    return rpcError(id, -32601, 'CancelTask is not supported by this agent.');
  }
  try {
    const task = await dependencies.cancelTask(taskId, dependencies.requesterAgentId);
    if (!task || task.requesterAgentId !== dependencies.requesterAgentId) {
      return rpcError(id, -32001, 'Task not found.');
    }
    if (task.status !== 'canceled') {
      return rpcError(id, -32002, 'The task is not cancelable because it is no longer queued.');
    }
    return rpcResult(id, toA2ATask(task));
  } catch {
    return rpcError(id, -32603, 'Task cancellation is temporarily unavailable.');
  }
};

const handleGetTask = async (dependencies: A2AJsonRpcDependencies, id: string | number, params: JsonRecord): Promise<A2AJsonRpcResponse> => {
  const taskId = params.id;
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return rpcError(id, -32602, 'Invalid params: task id is required.');
  }
  if (!dependencies.requesterAgentId.trim()) {
    return rpcError(id, -32603, 'Authenticated requester identity is unavailable.');
  }
  try {
    const task = await dependencies.getTask(taskId);
    // A task ID is not an authorization credential. Keep task retrieval
    // scoped to the authenticated creator and avoid revealing foreign IDs.
    if (!task || task.requesterAgentId !== dependencies.requesterAgentId) {
      return rpcError(id, -32001, 'Task not found.');
    }
    return rpcResult(id, toA2ATask(task));
  } catch {
    return rpcError(id, -32603, 'Task lookup is temporarily unavailable.');
  }
};

export const createA2AJsonRpcHandler = (dependencies: A2AJsonRpcDependencies) => {
  return async (payload: unknown): Promise<A2AJsonRpcResponse> => {
    if (!isRecord(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string' ||
        !hasOwn(payload, 'id') ||
        !((typeof payload.id === 'string') || (typeof payload.id === 'number' && Number.isFinite(payload.id)))) {
      return rpcError(null, -32600, 'Invalid Request');
    }

    const id = payload.id as string | number;
    if (!isRecord(payload.params)) return rpcError(id, -32602, 'Invalid params');

    if (payload.method === 'SendMessage') return handleSendMessage(dependencies, id, payload.params);
    if (payload.method === 'ListTasks') return handleListTasks(dependencies, id, payload.params);
    if (payload.method === 'CancelTask') return handleCancelTask(dependencies, id, payload.params);
    if (payload.method === 'GetTask') return handleGetTask(dependencies, id, payload.params);

    return rpcError(id, -32601, 'Method not found.');
  };
};
