import type { ErrorRequestHandler, RequestHandler } from 'express';
import { logger } from '../logger.js';

/** JSON 404 for every route that is not registered. */
export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'NOT_FOUND' });
};

function isMalformedJsonError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ((error as { type?: unknown }).type === 'entity.parse.failed') return true;
  return error instanceof SyntaxError && 'body' in error;
}

/**
 * Centralized error handling.
 *
 * - Malformed JSON bodies answer with the challenge's exact error contract:
 *   400 {"error":"MALFORMED_JSON"} (Problem Statement §8.4).
 * - Anything unexpected answers 500 with a generic JSON body; the message
 *   and stack trace only ever go to the server log, never to the client,
 *   so no internals or secrets leak in production.
 */
export const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (isMalformedJsonError(error)) {
    logger.warn('Rejected a request with a malformed JSON body');
    res.status(400).json({ error: 'MALFORMED_JSON' });
    return;
  }

  const message = error instanceof Error ? error.message : String(error);
  logger.error(
    `Unhandled request error: ${message}`,
    error instanceof Error ? error.stack : undefined,
  );
  res.status(500).json({ error: 'INTERNAL_ERROR' });
};
