import type { ClientSession } from 'mongodb';

/**
 * Shared plumbing for the repository layer (M3 §3).
 *
 * - RepositoryOptions: every repository method accepts an optional MongoDB
 *   ClientSession so a caller can join an ongoing transaction (see
 *   db/transaction.ts). Reads and writes inside a transaction MUST pass it.
 * - Repositories are persistence-only: no Express types, no HTTP knowledge.
 */

export type RepositoryOptions = {
  readonly session?: ClientSession | undefined;
};

/** Spreads the optional transaction session into driver options. */
export function driverOptions(options?: RepositoryOptions): {
  session: ClientSession | undefined;
} {
  return { session: options?.session };
}

/** UTC instant used for created_at/updated_at stamps. */
export function now(): Date {
  return new Date();
}
