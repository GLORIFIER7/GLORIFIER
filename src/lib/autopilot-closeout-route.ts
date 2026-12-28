import type { Application, Request, RequestHandler, Response } from 'express';
import type { AuthenticatedRequest } from './auth/backend-auth';
import {
  AutopilotMissionNotFoundError,
  AutopilotMissionStateError,
  cancelAutopilotMission,
  getAutopilotMissionReport,
  isTerminalAutopilotMission,
  provenanceReceiptLedger,
  reconcileAutopilotMission,
  recordAutopilotMissionReceipt,
  reviewAutopilotMission,
  type AutopilotReceiptLedger,
} from './autopilot-mission-closeout';
import {
  AutopilotMissionValidationError,
  type AutopilotMission,
  type AutopilotMissionStore,
} from './autopilot-mission-control';

export type AutopilotCloseoutRouteOptions = {
  requireOwner: RequestHandler;
  requireOwnerOrInternalService: RequestHandler;
  getStore: () => AutopilotMissionStore | null;
  receipts?: AutopilotReceiptLedger;
};

const actorOf = (req: Request): string => {
  const uid = (req as AuthenticatedRequest).auth?.uid;
  return typeof uid === 'string' ? uid.trim() : '';
};

/** Owner close-out of Autopilot missions. No route here starts, retries or approves execution. */
export function registerAutopilotCloseoutRoutes(app: Application, options: AutopilotCloseoutRouteOptions): void {
  const receipts = options.receipts ?? provenanceReceiptLedger;

  const run = (
    action: (store: AutopilotMissionStore, req: Request, actorId: string) => Promise<Record<string, unknown>>,
  ) => async (req: Request, res: Response) => {
    const store = options.getStore();
    if (!store) return res.status(503).json({ ok: false, error: 'Durable Autopilot mission persistence is unavailable' });
    const actorId = actorOf(req);
    if (req.method !== 'GET' && !actorId) return res.status(401).json({ ok: false, error: 'Authenticated owner identity is required' });
    try {
      return res.json({ ok: true, ...await action(store, req, actorId) });
    } catch (error) {
      if (error instanceof AutopilotMissionNotFoundError) return res.status(404).json({ ok: false, error: error.message });
      if (error instanceof AutopilotMissionValidationError) return res.status(400).json({ ok: false, error: error.message });
      if (error instanceof AutopilotMissionStateError) return res.status(409).json({ ok: false, error: error.message });
      console.error('[Autopilot] mission close-out failed:', error instanceof Error ? error.message : 'unknown error');
      return res.status(503).json({ ok: false, error: 'Autopilot mission close-out is unavailable' });
    }
  };

  // The mission is already closed durably when its receipt is written, so a failed receipt never
  // turns the answer into a failure. The report then lists the receipt as missing.
  const withReceipt = async (store: AutopilotMissionStore, mission: AutopilotMission, actorId: string) => {
    if (isTerminalAutopilotMission(mission)) {
      try {
        await recordAutopilotMissionReceipt(mission, actorId, receipts);
      } catch (error) {
        console.error('[Autopilot] mission receipt was not recorded:', error instanceof Error ? error.message : 'unknown error');
      }
    }
    return { report: await getAutopilotMissionReport(store, mission.id, receipts) };
  };

  app.get('/api/autopilot/missions/:id/report', options.requireOwnerOrInternalService, run(
    async (store, req) => ({ report: await getAutopilotMissionReport(store, String(req.params.id), receipts) }),
  ));

  app.post('/api/autopilot/missions/:id/cancel', options.requireOwner, run(async (store, req, actorId) => {
    const outcome = await cancelAutopilotMission(store, {
      missionId: String(req.params.id), actorId, reason: req.body?.reason,
    });
    return { settled: outcome.settled, changed: outcome.changed, ...await withReceipt(store, outcome.mission, actorId) };
  }));

  app.post('/api/autopilot/missions/:id/reconcile', options.requireOwner, run(async (store, req, actorId) => {
    const { mission } = await reconcileAutopilotMission(store, {
      missionId: String(req.params.id), actorId, decisions: req.body?.decisions,
    });
    return withReceipt(store, mission, actorId);
  }));

  app.post('/api/autopilot/missions/:id/review', options.requireOwner, run(async (store, req, actorId) => {
    const { mission, review, changed } = await reviewAutopilotMission(store, {
      missionId: String(req.params.id),
      reviewer: actorId,
      decision: req.body?.decision,
      reportSha256: req.body?.reportSha256,
      note: req.body?.note,
    });
    return { review, changed, ...await withReceipt(store, mission, actorId) };
  }));
}
