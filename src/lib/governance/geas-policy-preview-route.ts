import type { Application, RequestHandler } from 'express';
import { evaluateGeasPolicyPreview } from './geas-policy-engine';

/** The preview has no execution, persistence or provider dependencies. */
export function registerGeasPolicyPreview(app: Application, requireAuthentication: RequestHandler): void {
  app.post('/api/governance/evaluate', requireAuthentication, (req, res) => {
    res.json({ ok: true, result: evaluateGeasPolicyPreview(req.body) });
  });
}
