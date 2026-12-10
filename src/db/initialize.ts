import { getDb } from '../config/mongodb.js';
import { ensureIndexes } from './indexes.js';

/**
 * Safe, once-per-process database initialization (M3 §7).
 *
 * - Reuses the shared MongoClient from config/mongodb.ts (one pool, no new
 *   connections).
 * - Index creation happens here — memoized on the module, so it runs once
 *   per process and never on an incoming request.
 * - A failed attempt clears the memo so the next caller can retry; a
 *   successful one is never repeated.
 */
let initialization: Promise<void> | null = null;

export function initializeDatabase(): Promise<void> {
  if (initialization === null) {
    initialization = getDb()
      .then((db) => ensureIndexes(db))
      .catch((error: unknown) => {
        initialization = null; // allow a retry on the next call
        throw error;
      });
  }
  return initialization;
}

/** Test/teardown hook: forces the next initializeDatabase() to run again. */
export function resetDatabaseInitialization(): void {
  initialization = null;
}
