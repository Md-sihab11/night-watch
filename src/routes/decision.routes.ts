import { Router } from 'express';
import { validateEvent, validationErrorBody } from '../validators/validate-event.js';
import type { OrderingEngine } from '../ordering/engine.js';

export class DecisionPipelineUnavailableError extends Error {
  constructor() {
    super('The ordered M4 event pipeline is not registered');
    this.name = 'DecisionPipelineUnavailableError';
  }
}

export type DecisionPipeline = OrderingEngine;
export type DecisionPipelineProvider = () => Promise<DecisionPipeline>;

/**
 * The ordering engine owns persistence, idempotency, and sequencing. The
 * route performs the documented input validation before delegating.
 */
export function createDecisionRouter(
  pipeline?: DecisionPipeline | DecisionPipelineProvider,
): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const validation = validateEvent(req.body);
    if (!validation.ok) {
      res.status(400).json(validationErrorBody(validation));
      return;
    }

    if (pipeline === undefined) throw new DecisionPipelineUnavailableError();
    const engine = typeof pipeline === 'function' ? await pipeline() : pipeline;
    const response = await engine.process(validation.event);
    res.status(response.status).json(response.body);
  });

  return router;
}