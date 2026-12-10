import express from 'express';
import { createProductionOrderingEngine } from './decision/ordering-engine.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import {
  createDecisionRouter,
  type DecisionPipeline,
  type DecisionPipelineProvider,
} from './routes/decision.routes.js';
import { healthRouter } from './routes/health.routes.js';

// Application configuration only — server startup lives in server.ts.
export function createApp(
  pipeline: DecisionPipeline | DecisionPipelineProvider = createProductionOrderingEngine,
): express.Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use('/health', healthRouter);
  app.use('/decide', createDecisionRouter(pipeline));
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

const app = createApp();
export default app;
