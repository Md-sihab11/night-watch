import express from 'express';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { healthRouter } from './routes/health.routes.js';

// Application configuration only — server startup lives in server.ts.
const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use('/health', healthRouter);
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
