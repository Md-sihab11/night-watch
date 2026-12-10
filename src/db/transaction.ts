import { MongoClient, type ClientSession, type Db, type TransactionOptions } from 'mongodb';
import { getMongoClient } from '../config/mongodb.js';

/**
 * Transaction support (M3 §6).
 *
 * Requirements (verified):
 * - Multi-document transactions need a replica set or a sharded cluster.
 *   A standalone mongod rejects them with "Transaction numbers are only
 *   allowed on a replica set" (code 20) — this helper propagates that error.
 *   There is NO fallback to separate, non-atomic writes: financial state
 *   must never be half-applied.
 * - MongoDB Atlas: clusters run as replica sets and support transactions;
 *   verify your tier/region before relying on them (Atlas documentation,
 *   "Transactions" page). Local development needs `mongod --replSet rs0`
 *   plus rs.initiate().
 * - Every operation executed inside `work` MUST receive the same ClientSession
 *   (pass `{ session }` through RepositoryOptions), otherwise it runs outside
 *   the transaction and breaks atomicity.
 */

/**
 * Runs `work` inside one transaction on the given client: commits when the
 * callback resolves, aborts when it throws, always ends the session.
 *
 * Uses the driver's withTransaction(), which retries transient transaction
 * errors (labels TransientTransactionError / UnknownTransactionCommitResult)
 * per the driver's retry logic — the callback may therefore run more than
 * once and must be idempotent (it always is: writes are insert-once or
 * conditional updates guarded by unique indexes / status filters).
 */
export async function runInTransaction<T>(
  client: MongoClient,
  work: (session: ClientSession) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const session = client.startSession();
  try {
    return await session.withTransaction(() => work(session), options);
  } finally {
    await session.endSession();
  }
}

/**
 * Transaction on the shared connection pool (see config/mongodb.ts).
 * Fails loudly on a standalone topology — never degrades to sequential
 * non-atomic writes.
 */
export async function withTransaction<T>(
  work: (session: ClientSession) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const client = await getMongoClient();
  return runInTransaction(client, work, options);
}

/**
 * Topology probe used by integration tests to skip transaction cases on a
 * standalone server (replica set: setName present; mongos: msg "isdbgrid").
 */
export async function supportsTransactions(db: Db): Promise<boolean> {
  try {
    const hello = (await db.admin().command({ hello: 1 })) as {
      setName?: unknown;
      msg?: unknown;
    };
    return typeof hello.setName === 'string' || hello.msg === 'isdbgrid';
  } catch {
    return false;
  }
}
