import type { MongoClient, WithId } from 'mongodb';
import { getMongoClient } from '../config/mongodb.js';
import { env } from '../config/env.js';
import { getCollections } from '../db/collections.js';
import type { AccountDocument, SessionDocument, SessionStartEvent } from '../db/documents.js';
import { runInTransaction } from '../db/transaction.js';
import { AccountRepository } from './account.repository.js';
import { SessionRepository } from './session.repository.js';

/**
 * SESSION_START persistence (M3 §4).
 *
 * Verified against PS §7.7 / §6:
 * - config.night_start / night_end / hold_capacity_per_hour / gap_timeout_ms
 *   are stored on the session document (wire timestamps become Dates);
 * - config.accounts becomes one `accounts` document per A- account with
 *   opening_balance = balance (PS §7.7) and frozen = false (PS §10.5);
 * - config.rules is the ruleset in force from the start of the night
 *   (PS §7.7), replaced wholesale by RULES_UPDATE later;
 * - the whole initialization runs in ONE transaction: a night never exists
 *   without its accounts and accounts are never created without the night.
 *
 * Replica-set requirement (see db/transaction.ts): transactions need a
 * replica set or mongos — Atlas qualifies; a standalone mongod fails loudly
 * here instead of silently writing non-atomically.
 */

export type SessionInitInput = {
  session_id: string;
  config: SessionStartEvent['config'];
};

export type SessionInitResult = {
  session: WithId<SessionDocument>;
  accounts: Array<WithId<AccountDocument>>;
};

/** Wire timestamp → Date. M2 already validated the format; this guards the parse. */
function parseWireTimestamp(value: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid wire timestamp in SESSION_START config: ${value}`);
  }
  return parsed;
}

/**
 * Creates the night and its initial accounts atomically.
 * A duplicate SESSION_START for the same session_id surfaces as
 * DuplicateKeyError from the unique session index and aborts the
 * transaction — no partial night is ever left behind.
 */
export async function initializeSession(
  input: SessionInitInput,
  options?: { client?: MongoClient; dbName?: string },
): Promise<SessionInitResult> {
  const client = options?.client ?? (await getMongoClient());
  return runInTransaction(client, async (transactionSession) => {
    const db = client.db(options?.dbName ?? env.MONGODB_DB_NAME);
    const collections = getCollections(db);
    const sessions = new SessionRepository(collections.sessions);
    const accounts = new AccountRepository(collections.accounts);
    const tx = { session: transactionSession };

    const session = await sessions.create(
      {
        session_id: input.session_id,
        config: {
          night_start: parseWireTimestamp(input.config.night_start),
          night_end: parseWireTimestamp(input.config.night_end),
          hold_capacity_per_hour: input.config.hold_capacity_per_hour,
          gap_timeout_ms: input.config.gap_timeout_ms,
        },
        rules: input.config.rules,
      },
      tx,
    );

    await accounts.insertInitialAccounts(
      input.session_id,
      input.config.accounts.map((account) => ({
        account_id: account.account_id,
        customer_id: account.customer_id,
        opening_balance: account.balance,
      })),
      tx,
    );

    // Read back inside the same transaction so the result matches what was
    // committed (insertMany does not return the documents).
    const storedAccounts = await accounts.findAllBySession(input.session_id, tx);

    return { session, accounts: storedAccounts };
  });
}
