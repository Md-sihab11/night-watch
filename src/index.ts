import app from './app.js';

/**
 * Vercel serverless entry point.
 *
 * Exports the configured Express application as the default export and never
 * calls app.listen(). The MongoClient is created once and reused across
 * invocations by src/config/mongodb.ts, so no new client is created per
 * request.
 */
export default app;
