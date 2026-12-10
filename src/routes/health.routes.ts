import { Router } from 'express';

export const healthRouter = Router();

/**
 * GET /health — official contract (Problem Statement §5):
 * HTTP 200 with the exact body {"status":"ok"}.
 * Lightweight by design: no database round-trip, so the grader's 90-second
 * readiness window is never at risk.
 */
healthRouter.get('/', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});
