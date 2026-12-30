import express, { type Express, type Request, type Response } from 'express';
import {
  buildA2AAgentCard,
  createA2AJsonRpcHandler,
  A2A_AGENT_CARD_PATH,
  A2A_PROTOCOL_VERSION,
  isCompatibleA2AProtocolVersion,
  validatedA2AOrigin,
  validRpcId,
  type A2ACancelTaskOutcome,
  type A2ACreateTaskInput,
  type A2AListTasksInput,
  type A2ATaskListPage,
  type A2ATaskLike,
} from './a2a-v1';
import { A2A_AGENT_CARD_JWKS_PATH, serveAgentCardDiscovery } from './a2a-agent-card-signature';

export interface A2AExpressAuthenticatedRequest extends Request {
  auth?: { uid?: string };
}

export interface A2AExpressDependencies {
  getPublicBaseUrl(): string;
  getAgentVersion(): string;
  /** Optional owner-provisioned EC P-256 private JWK. Without it the card is served unsigned. */
  getAgentCardSigningKey?(): string | undefined;
  isPersistenceConfigured(): boolean;
  initializePersistence(): Promise<void>;
  createTask(input: A2ACreateTaskInput): A2ATaskLike | Promise<A2ATaskLike>;
  getTask(id: string, requesterAgentId: string): A2ATaskLike | null | Promise<A2ATaskLike | null>;
  getTaskForIdempotencyKey?(key: string, requesterAgentId: string): A2ATaskLike | null | Promise<A2ATaskLike | null>;
  listTasks(requesterAgentId: string, input: A2AListTasksInput): A2ATaskListPage | Promise<A2ATaskListPage>;
  cancelTask?(id: string, requesterAgentId: string): A2ACancelTaskOutcome | null | Promise<A2ACancelTaskOutcome | null>;
}

/** `reason` becomes a typed ErrorInfo detail, the only shape A2A 9.5 allows in `error.data`. */
function jsonRpcHttpError(
  res: Response,
  status: number,
  code: number,
  message: string,
  reason?: string,
  metadata?: Record<string, string>,
) {
  const id: unknown = (res.req.body as { id?: unknown } | null | undefined)?.id;
  return res.status(status).type('application/json').json({
    jsonrpc: '2.0',
    id: validRpcId(id) ? id : null,
    error: {
      code,
      message,
      ...(reason === undefined ? {} : {
        data: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason,
          domain: 'a2a-protocol.org',
          ...(metadata === undefined ? {} : { metadata }),
        }],
      }),
    },
  });
}

/**
 * Install the exact production JSON parser and protocol-safe error mapping
 * used by the backend A2A route. Keep this shared with HTTP-level tests.
 */
export function configureA2AJsonRpcBodyParsing(app: Express): void {
  app.use('/api/a2a/v1', express.json({
    limit: '64kb',
    strict: false,
    type: ['application/json', 'application/a2a+json'],
  }));
  app.use('/api/a2a/v1', (error: unknown, _req: Request, res: Response, next: express.NextFunction) => {
    const parserError = error as { type?: string } | null;
    if (parserError?.type === 'entity.too.large') {
      return res.status(413).type('application/json').json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32602, message: 'A2A request body exceeds 65,536 bytes.' },
      });
    }
    if (parserError?.type === 'entity.parse.failed' || parserError?.type === 'entity.verify.failed') {
      return res.status(400).type('application/json').json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: request body must be valid JSON.' },
      });
    }
    return next(error);
  });
}

async function initializeIfConfigured(dependencies: A2AExpressDependencies): Promise<boolean> {
  if (!dependencies.isPersistenceConfigured()) return false;
  await dependencies.initializePersistence();
  return true;
}

export function createA2AExpressRouter(dependencies: A2AExpressDependencies) {
  const router = express.Router();

  // The same discovery as the edge Worker, so that both serve one signature and caching policy.
  const serveDiscovery = (path: string) => async (req: Request, res: Response) => {
    const publicBaseUrl = dependencies.getPublicBaseUrl().trim();
    if (!publicBaseUrl) {
      return res.status(503).json({ ok: false, code: 'A2A_PUBLIC_URL_NOT_CONFIGURED' });
    }
    try {
      const origin = validatedA2AOrigin(publicBaseUrl);
      const card = buildA2AAgentCard(origin, dependencies.getAgentVersion()) as unknown as Record<string, unknown>;
      const ifNoneMatch = req.get('If-None-Match');
      const served = await serveAgentCardDiscovery(new Request(origin + path, {
        method: req.method, headers: ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {},
      }), card, origin, dependencies.getAgentCardSigningKey?.());
      served.headers.forEach((value, name) => res.setHeader(name, value));
      const body = await served.text();
      return body ? res.status(served.status).send(body) : res.status(served.status).end();
    } catch {
      return res.status(503).json({ ok: false, code: 'A2A_PUBLIC_URL_INVALID' });
    }
  };
  router.get(A2A_AGENT_CARD_PATH, serveDiscovery(A2A_AGENT_CARD_PATH));
  router.get(A2A_AGENT_CARD_JWKS_PATH, serveDiscovery(A2A_AGENT_CARD_JWKS_PATH));

  router.post('/api/a2a/v1', async (req: A2AExpressAuthenticatedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const requestedVersion = req.get('A2A-Version') || String(req.query['A2A-Version'] || '');
    // The protocol defines an omitted version as 0.3; this interface only
    // advertises 1.0, so reject omitted and unsupported versions explicitly.
    if (!isCompatibleA2AProtocolVersion(requestedVersion)) {
      return jsonRpcHttpError(res, 400, -32009,
        `A2A protocol version ${(requestedVersion || '0.3').slice(0, 32)} is not supported. Supported versions: ${A2A_PROTOCOL_VERSION}.`,
        'VERSION_NOT_SUPPORTED', { supportedVersions: A2A_PROTOCOL_VERSION });
    }

    if (!req.is(['application/json', 'application/a2a+json'])) {
      return jsonRpcHttpError(res, 415, -32005, 'Content-Type must be application/a2a+json or application/json.');
    }

    try {
      if (!(await initializeIfConfigured(dependencies))) {
        return jsonRpcHttpError(res, 503, -32000, 'A2A persistent task storage is not configured.', 'A2A_PERSISTENCE_NOT_CONFIGURED');
      }
    } catch {
      return jsonRpcHttpError(res, 503, -32000, 'A2A persistent task storage is unavailable.', 'A2A_PERSISTENCE_UNAVAILABLE');
    }

    let bodyBytes: number;
    try {
      bodyBytes = Buffer.byteLength(JSON.stringify(req.body ?? null), 'utf8');
    } catch {
      return jsonRpcHttpError(res, 400, -32600, 'Invalid JSON-RPC request body.');
    }
    if (bodyBytes > 65_536) {
      return jsonRpcHttpError(res, 413, -32602, 'A2A request body exceeds 65,536 bytes.');
    }

    const requesterAgentId = String(req.auth?.uid || '').trim();
    const handle = createA2AJsonRpcHandler({
      requesterAgentId,
      queuedTasksNeedApproval: true,
      createTask: dependencies.createTask,
      getTask: (id) => dependencies.getTask(id, requesterAgentId),
      ...(dependencies.getTaskForIdempotencyKey
        ? { getTaskForIdempotencyKey: (key: string, authenticatedRequesterId: string) => dependencies.getTaskForIdempotencyKey!(key, authenticatedRequesterId) }
        : {}),
      listTasks: (input) => dependencies.listTasks(requesterAgentId, input),
      ...(dependencies.cancelTask
        ? { cancelTask: (id: string, authenticatedRequesterId: string) => dependencies.cancelTask!(id, authenticatedRequesterId) }
        : {}),
    });
    try {
      const response = await handle(req.body);
      return res.status(200).type('application/json').json(response);
    } catch {
      return jsonRpcHttpError(res, 500, -32603, 'A2A request failed unexpectedly.');
    }
  });

  return router;
}
