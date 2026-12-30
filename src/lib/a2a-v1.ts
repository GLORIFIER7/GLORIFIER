import type { A2ATask, A2ATaskStatusFilter } from './a2a-runtime';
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
/**
 * What the runtime records on a blocked task that it sent to a provider and got no answer for.
 * Every other blocked task was refused before it ran.
 */
export const A2A_UNKNOWN_OUTCOME_ERROR =
  'Provider execution outcome is unknown; reconciliation required before any new dispatch.';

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
  statuses?: A2ATaskStatusFilter[];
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

export interface A2ACancelTaskOutcome {
  task: A2ATaskLike;
  transitioned: boolean;
}

export interface A2AJsonRpcDependencies {
  requesterAgentId: string;
  /** Every queued task waits for the owner's approval, so it is reported as TASK_STATE_AUTH_REQUIRED (A2A 1.0 section 7.6). */
  queuedTasksNeedApproval?: boolean;
  /** Optional trusted adapter summary for a single validated data part; the full part remains in task input. */
  describeSingleDataPart?(data: unknown): string | undefined;
  /** Optional trusted adapter for direct replies to validated new messages. */
  createDirectMessage?(input: A2ACreateTaskInput): A2ADirectMessage | null | Promise<A2ADirectMessage | null>;
  createTask(input: A2ACreateTaskInput): A2ATaskLike | Promise<A2ATaskLike>;
  getTask(id: string): A2ATaskLike | null | Promise<A2ATaskLike | null>;
  /** Requester-scoped existence check for server-issued taskless contexts. */
  hasDirectContext?(id: string, requesterAgentId: string): boolean | Promise<boolean>;
  /** Requester-scoped replay lookup; the create/upsert remains responsible for payload fingerprint validation. */
  getTaskForIdempotencyKey?(key: string, requesterAgentId: string): A2ATaskLike | null | Promise<A2ATaskLike | null>;
  listTasks(input: A2AListTasksInput): A2ATaskListPage | Promise<A2ATaskListPage>;
  /** Atomic requester-scoped cancellation. Only a committed state transition reports transitioned=true. */
  cancelTask?(id: string, requesterAgentId: string): A2ACancelTaskOutcome | null | Promise<A2ACancelTaskOutcome | null>;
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
      description: 'Accepts a new text or structured-data task request, records it in the GLORIFIER task queue, and returns its task identifier. Every newly submitted task remains pending human-owner approval before execution. Until the owner decides, its state is TASK_STATE_AUTH_REQUIRED, also for a sender that waits for the answer. Nonterminal task continuation is supported within the authenticated requester context. Streaming and push notifications are not supported by this interface.',
      tags: ['task-intake', 'human-approval', 'governance', 'task-status'],
      examples: ['Submit a proposal for human-owner review.'],
      inputModes: ['text/plain', 'application/json'],
      outputModes: ['application/json'],
    }],
  };
}

function statusFor(task: A2ATaskLike, queuedNeedsApproval: boolean): {
  state: 'TASK_STATE_AUTH_REQUIRED' | 'TASK_STATE_SUBMITTED' | 'TASK_STATE_WORKING' | 'TASK_STATE_COMPLETED' | 'TASK_STATE_FAILED' | 'TASK_STATE_REJECTED' | 'TASK_STATE_CANCELED';
  message: string;
} {
  switch (task.status) {
    case 'queued':
      if (queuedNeedsApproval) {
        return {
          state: 'TASK_STATE_AUTH_REQUIRED',
          message: 'This request waits for approval by the GLORIFIER owner, and nothing runs before that. The sender cannot give the approval. Read the decision with GetTask.',
        };
      }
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
      // Rejected means "never ran", and a caller may then send the work again.
      if (task.error === A2A_UNKNOWN_OUTCOME_ERROR) {
        return { state: 'TASK_STATE_FAILED', message: 'The outcome of this task is unknown and it may have run. Check before sending it again.' };
      }
      return { state: 'TASK_STATE_REJECTED', message: 'The task was blocked by GLORIFIER governance.' };
    case 'canceled':
      return { state: 'TASK_STATE_CANCELED', message: 'The task was canceled before execution.' };
  }
}

export function toA2ATask(task: A2ATaskLike, includeArtifacts = true, queuedNeedsApproval = false) {
  const mapped = statusFor(task, queuedNeedsApproval);
  // A failed task's result (for example partial output from an incomplete provider response)
  // is retained internally as evidence but is never published as a task artifact.
  const artifacts = !includeArtifacts || task.status === 'failed' || task.result === undefined || task.result === null ? [] : [{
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

type RpcId = string | number;
type ParsedSendMessage = Exclude<NonNullable<ReturnType<typeof messageText>>, { unsupportedMedia: true }>;
type RpcOperation = (dependencies: A2AJsonRpcDependencies, id: RpcId, params: JsonRecord) => Promise<A2AJsonRpcResponse>;

const isNonemptyString = (value: unknown): value is string =>
  typeof value === 'string' && Boolean(value.trim());

const requesterUnavailable = (id: RpcId) =>
  rpcError(id, -32603, 'Authenticated requester identity is unavailable.');

const taskNotFound = (id: RpcId) => rpcError(id, -32001, 'Task not found.');

const isOwnedTask = (task: A2ATaskLike | null, requester: string): task is A2ATaskLike =>
  Boolean(task && task.requesterAgentId === requester);

const validSendConfiguration = (value: unknown): boolean =>
  isRecord(value) && (!hasOwn(value, 'returnImmediately') || typeof value.returnImmediately === 'boolean');

const validateSendConfiguration = (id: RpcId, params: JsonRecord): A2AJsonRpcResponse | undefined => {
  if (hasOwn(params, 'configuration') && !validSendConfiguration(params.configuration)) {
    return rpcError(id, -32602, 'Invalid SendMessage configuration');
  }
  if (isRecord(params.configuration) && hasOwn(params.configuration, 'taskPushNotificationConfig')) {
    return rpcError(id, -32003, 'Push notifications are not supported by this agent.');
  }
  return undefined;
};

const validateParsedMessage = (
  id: RpcId,
  requester: string,
  parsed: ReturnType<typeof messageText>,
): { parsed: ParsedSendMessage } | { response: A2AJsonRpcResponse } => {
  if (!parsed) {
    return { response: rpcError(
      id, -32602,
      'Invalid message. Submit a user message with text or JSON data parts and at most 20,000 characters.',
    ) };
  }
  if (!requester.trim()) return { response: requesterUnavailable(id) };
  if ('unsupportedMedia' in parsed) {
    return { response: rpcError(id, -32005, 'Message media type is not supported.') };
  }
  return { parsed };
};

const parseSendRequest = (dependencies: A2AJsonRpcDependencies, id: RpcId, params: JsonRecord) => {
  if (!isRecord(params.message)) {
    return { response: rpcError(id, -32602, 'Invalid params: message is required.') } as const;
  }
  const configurationError = validateSendConfiguration(id, params);
  if (configurationError) return { response: configurationError } as const;
  return validateParsedMessage(id, dependencies.requesterAgentId, messageText(params.message, dependencies.describeSingleDataPart));
};

const taskContextId = (task: A2ATaskLike): string => task.parentTaskId || task.id;

const matchesContext = (contextId: string, supplied?: string): boolean =>
  !supplied || supplied === contextId;

const permitsContinuation = async (dependencies: A2AJsonRpcDependencies, existing: A2ATaskLike, messageId: string): Promise<boolean> => {
  if (!['completed', 'failed', 'blocked', 'canceled'].includes(existing.status)) return true;
  if (!dependencies.getTaskForIdempotencyKey) return false;
  // A matching key permits only an attempted exact replay. The durable
  // create/upsert still checks the stored payload fingerprint.
  const replay = await dependencies.getTaskForIdempotencyKey(messageId, dependencies.requesterAgentId);
  return isOwnedTask(replay, dependencies.requesterAgentId);
};

const resolveMessageContext = async (
  dependencies: A2AJsonRpcDependencies,
  id: RpcId,
  parsed: ParsedSendMessage,
  referenceTaskId: string | undefined,
): Promise<{ parentTaskId: string | undefined } | { response: A2AJsonRpcResponse }> => {
  if (!referenceTaskId) return { parentTaskId: undefined };
  const existing = await dependencies.getTask(referenceTaskId);
  if (!isOwnedTask(existing, dependencies.requesterAgentId)) {
    // A context-only request can start a task in an existing conversation.
    // An explicit taskId must still resolve to an owned task.
    if (!existing && !parsed.taskId && parsed.contextId &&
        await dependencies.hasDirectContext?.(parsed.contextId, dependencies.requesterAgentId)) {
      return { parentTaskId: parsed.contextId };
    }
    return { response: taskNotFound(id) };
  }
  const contextId = taskContextId(existing);
  if (!matchesContext(contextId, parsed.contextId)) return { response: taskNotFound(id) };
  if (!await permitsContinuation(dependencies, existing, parsed.messageId)) {
    return { response: rpcError(id, -32004, 'A task in a terminal state cannot accept additional messages.') };
  }
  return { parentTaskId: contextId };
};

const makeTaskInput = (dependencies: A2AJsonRpcDependencies, parsed: ParsedSendMessage, parentTaskId?: string): A2ACreateTaskInput => ({
  requesterAgentId: dependencies.requesterAgentId,
  capability: 'a2a-message-intake',
  objective: parsed.text,
  input: { messageId: parsed.messageId, parts: parsed.normalizedParts },
  idempotencyKey: parsed.messageId,
  ...(parentTaskId ? { parentTaskId } : {}),
});

const createMessageResult = async (
  dependencies: A2AJsonRpcDependencies,
  id: RpcId,
  input: A2ACreateTaskInput,
  referenceTaskId: string | undefined,
  returnImmediately: boolean,
): Promise<A2AJsonRpcResponse> => {
  if (!referenceTaskId && dependencies.createDirectMessage) {
    const direct = await dependencies.createDirectMessage(input);
    if (direct) return rpcResult(id, { message: direct });
  }
  const task = await dependencies.createTask(input);
  const view = toA2ATask(task, true, dependencies.queuedTasksNeedApproval);
  // Only a repeated message can find its task in progress. A waiting send must not return in that state.
  if (dependencies.queuedTasksNeedApproval && !returnImmediately && view.status.state === 'TASK_STATE_WORKING') {
    return rpcError(id, -32004, 'This request is already being processed, and waiting for its result is not supported. Read it with GetTask, or set configuration.returnImmediately to true.');
  }
  return rpcResult(id, { task: view });
};

const sendFailure = (id: RpcId, error: unknown): A2AJsonRpcResponse => {
  if (error instanceof Error && error.name === 'A2AIdempotencyConflictError') {
    return rpcError(id, -32602, 'messageId was already used with different content.');
  }
  // Keep diagnostics free of submitted content, credentials and provider details.
  console.warn('[A2A] Durable task creation failed.', {
    errorName: error instanceof Error ? error.name : 'UnknownError',
  });
  return rpcError(id, -32603, 'The task could not be recorded.');
};

const handleSendMessage: RpcOperation = async (dependencies, id, params) => {
  const validated = parseSendRequest(dependencies, id, params);
  if ('response' in validated) return validated.response;
  const { parsed } = validated;
  try {
    const referenceTaskId = parsed.taskId || parsed.contextId;
    const context = await resolveMessageContext(dependencies, id, parsed, referenceTaskId);
    if ('response' in context) return context.response;
    const returnImmediately = isRecord(params.configuration) && params.configuration.returnImmediately === true;
    return await createMessageResult(dependencies, id, makeTaskInput(dependencies, parsed, context.parentTaskId), referenceTaskId, returnImmediately);
  } catch (error) {
    return sendFailure(id, error);
  }
};

const validPageToken = (value: unknown): boolean =>
  value === undefined || (typeof value === 'string' && value.length <= 2048);

const validListContext = (value: unknown): boolean =>
  value === undefined || (isNonemptyString(value) && value.length <= 256);

const validTimestamp = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  // RFC 3339 allows lowercase "t" and "z"; normalize them before checking and parsing.
  const normalized = value.replace(/^(\d{4}-\d{2}-\d{2})t/, '$1T').replace(/z$/, 'Z');
  const parts = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(normalized);
  if (!parts || parts[0] !== normalized) return false;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  // Date.parse can normalize an impossible day into the following month.
  return day <= daysInMonth && Number.isFinite(Date.parse(normalized));
};

const validateListFilters = (id: RpcId, params: JsonRecord): A2AJsonRpcResponse | undefined => {
  if (!validPageToken(params.pageToken)) {
    return rpcError(id, -32602, 'pageToken must be a string no longer than 2,048 characters.');
  }
  if (!validListContext(params.contextId)) {
    return rpcError(id, -32602, 'contextId must be a non-empty string no longer than 256 characters.');
  }
  if (params.statusTimestampAfter !== undefined && !validTimestamp(params.statusTimestampAfter)) {
    return rpcError(id, -32602, 'statusTimestampAfter must be a valid RFC 3339 timestamp.');
  }
  return undefined;
};

const listStatusMap: Readonly<Record<string, A2ATaskStatusFilter[]>> = {
  TASK_STATE_SUBMITTED: ['queued'],
  TASK_STATE_WORKING: ['running', 'degraded'],
  TASK_STATE_COMPLETED: ['completed'],
  TASK_STATE_FAILED: ['failed', 'unknown-outcome'],
  TASK_STATE_REJECTED: ['blocked'],
  TASK_STATE_CANCELED: ['canceled'],
};

const approvalListStatusMap: typeof listStatusMap = {
  ...listStatusMap, TASK_STATE_SUBMITTED: [], TASK_STATE_AUTH_REQUIRED: ['queued'],
};

const listStatusesFor = (dependencies: A2AJsonRpcDependencies): typeof listStatusMap =>
  dependencies.queuedTasksNeedApproval ? approvalListStatusMap : listStatusMap;

const validListStatus = (value: unknown, statuses: typeof listStatusMap): boolean =>
  value === undefined || (typeof value === 'string' && hasOwn(statuses, value));

const validPageSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100;

const makeListInput = (params: JsonRecord, pageSize: number, statuses: typeof listStatusMap): A2AListTasksInput => ({
  pageSize,
  ...(typeof params.pageToken === 'string' ? { pageToken: params.pageToken } : {}),
  ...(typeof params.contextId === 'string' ? { contextId: params.contextId } : {}),
  ...(typeof params.status === 'string' ? { statuses: [...statuses[params.status]] } : {}),
  ...(typeof params.statusTimestampAfter === 'string' ? { statusTimestampAfter: params.statusTimestampAfter } : {}),
});

const readPageSize = (params: JsonRecord): unknown =>
  params.pageSize === undefined ? 50 : params.pageSize;

const parseListRequest = (dependencies: A2AJsonRpcDependencies, id: RpcId, params: JsonRecord):
  { input: A2AListTasksInput } | { response: A2AJsonRpcResponse } => {
  if (!dependencies.requesterAgentId.trim()) return { response: requesterUnavailable(id) };
  const pageSize = readPageSize(params);
  if (!validPageSize(pageSize)) {
    return { response: rpcError(id, -32602, 'pageSize must be an integer from 1 through 100.') };
  }
  const filterError = validateListFilters(id, params);
  if (filterError) return { response: filterError };
  const statuses = listStatusesFor(dependencies);
  if (!validListStatus(params.status, statuses)) {
    return { response: rpcError(id, -32602, 'status is not a supported A2A task state.') };
  }
  return { input: makeListInput(params, pageSize, statuses) };
};

const listFailure = (id: RpcId, error: unknown): A2AJsonRpcResponse => {
  if (error instanceof Error && error.name === 'A2AInvalidPageTokenError') {
    return rpcError(id, -32602, 'The task page token or filter is invalid.');
  }
  return rpcError(id, -32603, 'Task listing is temporarily unavailable.');
};

const handleListTasks: RpcOperation = async (dependencies, id, params) => {
  const validated = parseListRequest(dependencies, id, params);
  if ('response' in validated) return validated.response;
  const { input } = validated;
  // A valid state that no task here can have. A store would read an empty filter as "any state".
  if (input.statuses?.length === 0) {
    return rpcResult(id, { tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 });
  }
  try {
    const page = await dependencies.listTasks(input);
    const includeArtifacts = params.includeArtifacts === true;
    return rpcResult(id, {
      tasks: page.tasks.map((task) => {
        const view = toA2ATask(task, includeArtifacts, dependencies.queuedTasksNeedApproval);
        if (includeArtifacts) return view;
        const { artifacts: _artifacts, ...withoutArtifacts } = view;
        return withoutArtifacts;
      }),
      nextPageToken: page.nextPageToken,
      pageSize: page.pageSize,
      totalSize: page.totalSize,
    });
  } catch (error) {
    return listFailure(id, error);
  }
};

const validateTaskRequest = (dependencies: A2AJsonRpcDependencies, id: RpcId, params: JsonRecord):
  { taskId: string } | { response: A2AJsonRpcResponse } => {
  if (!isNonemptyString(params.id)) {
    return { response: rpcError(id, -32602, 'Invalid params: task id is required.') };
  }
  if (!dependencies.requesterAgentId.trim()) return { response: requesterUnavailable(id) };
  return { taskId: params.id };
};

const cancelResult = (id: RpcId, outcome: A2ACancelTaskOutcome | null, requester: string): A2AJsonRpcResponse => {
  if (!outcome || !isOwnedTask(outcome.task, requester)) return taskNotFound(id);
  const { task, transitioned } = outcome;
  if (transitioned !== true || task.status !== 'canceled') {
    return rpcError(id, -32002, 'The task is not cancelable because it is no longer queued.');
  }
  return rpcResult(id, toA2ATask(task));
};

const handleCancelTask: RpcOperation = async (dependencies, id, params) => {
  const validated = validateTaskRequest(dependencies, id, params);
  if ('response' in validated) return validated.response;
  if (!dependencies.cancelTask) {
    return rpcError(id, -32601, 'CancelTask is not supported by this agent.');
  }
  try {
    const outcome = await dependencies.cancelTask(validated.taskId, dependencies.requesterAgentId);
    return cancelResult(id, outcome, dependencies.requesterAgentId);
  } catch {
    return rpcError(id, -32603, 'Task cancellation is temporarily unavailable.');
  }
};

const handleGetTask: RpcOperation = async (dependencies, id, params) => {
  const validated = validateTaskRequest(dependencies, id, params);
  if ('response' in validated) return validated.response;
  try {
    const task = await dependencies.getTask(validated.taskId);
    // A task ID is not an authorization credential; never expose foreign tasks.
    if (!isOwnedTask(task, dependencies.requesterAgentId)) return taskNotFound(id);
    return rpcResult(id, toA2ATask(task, true, dependencies.queuedTasksNeedApproval));
  } catch {
    return rpcError(id, -32603, 'Task lookup is temporarily unavailable.');
  }
};

export const validRpcId = (value: unknown): value is RpcId =>
  typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

const validRpcEnvelope = (value: unknown): value is JsonRecord & { id: RpcId; method: string } =>
  isRecord(value) && value.jsonrpc === '2.0' && typeof value.method === 'string' &&
  hasOwn(value, 'id') && validRpcId(value.id);

// A2A 1.0 section 3.3.4: operations behind a capability that buildA2AAgentCard
// declares as false must return that capability's error, not "method not found".
// Move a method out of here in the same change that turns its capability on.
const PUSH_NOTIFICATION_METHODS: ReadonlySet<string> = new Set([
  'CreateTaskPushNotificationConfig', 'GetTaskPushNotificationConfig',
  'ListTaskPushNotificationConfigs', 'DeleteTaskPushNotificationConfig',
]);
const UNSUPPORTED_METHODS: ReadonlySet<string> = new Set([
  'SendStreamingMessage', 'SubscribeToTask', 'GetExtendedAgentCard',
]);

// Explicit protocol routing: a caller-controlled name cannot select a callable value.
const dispatchRpcOperation = (
  dependencies: A2AJsonRpcDependencies,
  id: RpcId,
  method: string,
  params: JsonRecord,
): Promise<A2AJsonRpcResponse> => {
  switch (method) {
    case 'SendMessage':
      return handleSendMessage(dependencies, id, params);
    case 'ListTasks':
      return handleListTasks(dependencies, id, params);
    case 'CancelTask':
      return handleCancelTask(dependencies, id, params);
    case 'GetTask':
      return handleGetTask(dependencies, id, params);
    default:
      if (PUSH_NOTIFICATION_METHODS.has(method)) {
        return Promise.resolve(rpcError(id, -32003, 'Push notifications are not supported by this agent.'));
      }
      if (UNSUPPORTED_METHODS.has(method)) {
        return Promise.resolve(rpcError(id, -32004, 'This operation is not supported by this agent.'));
      }
      return Promise.resolve(rpcError(id, -32601, 'Method not found.'));
  }
};

export const createA2AJsonRpcHandler = (dependencies: A2AJsonRpcDependencies) =>
  async (payload: unknown): Promise<A2AJsonRpcResponse> => {
    if (!validRpcEnvelope(payload)) return rpcError(null, -32600, 'Invalid Request');
    if (!isRecord(payload.params)) return rpcError(payload.id, -32602, 'Invalid params');
    return await dispatchRpcOperation(dependencies, payload.id, payload.method, payload.params);
  };
