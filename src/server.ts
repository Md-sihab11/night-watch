import app from './app.js';
import { env } from './config/env.js';
import { closeMongo } from './config/mongodb.js';
import { initializeDatabase } from './db/initialize.js';
import { logger } from './logger.js';

const server = app.listen(env.PORT, () => {
  logger.info(
    `Night Watch API listening on port ${env.PORT} (${env.NODE_ENV})`,
  );
  // Warm up database indexes once at startup — never per request (M3 §7).
  // Non-blocking: /health and the server stay up even if MongoDB is down;
  // repositories retry initialization on first use (initialize.ts).
  void initializeDatabase().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Database initialization failed at startup: ${message}`);
  });
});

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    logger.error(`Port ${env.PORT} is already in use`);
  } else {
    logger.error(`Failed to start the HTTP server: ${error.message}`);
  }
  process.exit(1);
});

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down gracefully`);

  const forceExit = setTimeout(() => {
    logger.error('Graceful shutdown timed out after 10s, forcing exit');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  server.close(() => {
    closeMongo()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Failed to close the MongoDB connection: ${message}`);
      })
      .finally(() => {
        clearTimeout(forceExit);
        logger.info('Shutdown complete');
        process.exit(0);
      });
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
