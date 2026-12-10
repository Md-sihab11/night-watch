import type { Collection, Filter, InsertManyResult, UpdateFilter, WithId } from 'mongodb';
import type { AccountDocument, AccountInsert } from '../db/documents.js';
import { COLLECTIONS } from '../db/collections.js';
import { rethrowDuplicateKey } from '../db/errors.js';
import { driverOptions, now, type RepositoryOptions } from './common.js';

/**
 * accounts repository (M3 §4, §5).
 *
 * Session isolation: every filter carries session_id — balances of one night
 * are unreachable from another night.
 *
 * Atomicity: balance changes go through $inc or findOneAndUpdate with a
 * caller-supplied guard, never read-modify-write. Policy (whether a debit is
 * allowed) lives in the future decision pipeline, not here.
 */
export class AccountRepository {
  private readonly accounts: Collection<AccountDocument>;

  constructor(collection: Collection<AccountDocument>) {
    this.accounts = collection;
  }

  /**
   * Creates the initial A- accounts of a night from config.accounts
   * (PS §7.7): opening_balance = balance, frozen = false (PS §10.5 starts
   * every account unfrozen). Duplicate (session_id, account_id) →
   * DuplicateKeyError instead of a second opening balance.
   */
  async insertInitialAccounts(
    sessionId: string,
    seeds: readonly AccountInsert[],
    options?: RepositoryOptions,
  ): Promise<InsertManyResult<AccountDocument>> {
    const timestamp = now();
    const documents = seeds.map((seed) => ({
      session_id: sessionId,
      account_id: seed.account_id,
      customer_id: seed.customer_id,
      opening_balance: seed.opening_balance,
      balance: seed.opening_balance,
      frozen: false,
      created_at: timestamp,
      updated_at: timestamp,
    }));
    try {
      return await this.accounts.insertMany(documents, driverOptions(options));
    } catch (error) {
      return rethrowDuplicateKey(COLLECTIONS.accounts, error);
    }
  }

  async findByAccountId(
    sessionId: string,
    accountId: string,
    options?: RepositoryOptions,
  ): Promise<WithId<AccountDocument> | null> {
    return this.accounts.findOne({ session_id: sessionId, account_id: accountId }, driverOptions(options));
  }

  async findAllBySession(sessionId: string, options?: RepositoryOptions): Promise<Array<WithId<AccountDocument>>> {
    return this.accounts.find({ session_id: sessionId }, driverOptions(options)).sort({ account_id: 1 }).toArray();
  }

  async exists(sessionId: string, accountId: string, options?: RepositoryOptions): Promise<boolean> {
    const found = await this.accounts.findOne(
      { session_id: sessionId, account_id: accountId },
      { ...driverOptions(options), projection: { _id: 1 } },
    );
    return found !== null;
  }

  /**
   * Atomic balance movement ($inc). The sign is the caller's policy (PS §10.1
   * credits money in, debits money out); guards such as "balance >= amount"
   * belong in conditionalUpdate so the check and the change are one op.
   */
  async adjustBalance(
    sessionId: string,
    accountId: string,
    delta: number,
    options?: RepositoryOptions,
  ): Promise<WithId<AccountDocument> | null> {
    return this.accounts.findOneAndUpdate(
      { session_id: sessionId, account_id: accountId },
      { $inc: { balance: delta }, $set: { updated_at: now() } },
      { ...driverOptions(options), returnDocument: 'after' },
    );
  }

  /**
   * Atomic compare-and-swap: `condition` and the update execute as one
   * operation, so concurrent requests can never both pass the guard.
   * Returns the updated document, or null when the guard failed (or the
   * account does not exist in this session).
   */
  async conditionalUpdate(
    sessionId: string,
    accountId: string,
    condition: Filter<AccountDocument>,
    update: UpdateFilter<AccountDocument>,
    options?: RepositoryOptions,
  ): Promise<WithId<AccountDocument> | null> {
    return this.accounts.findOneAndUpdate(
      { ...condition, session_id: sessionId, account_id: accountId },
      { ...update, $set: { ...(update.$set ?? {}), updated_at: now() } },
      { ...driverOptions(options), returnDocument: 'after' },
    );
  }

  /**
   * PS §10.5: freezes an account for the rest of the night. Idempotent —
   * re-freezing an already frozen account is a no-op, never an error.
   */
  async setFrozen(
    sessionId: string,
    accountId: string,
    options?: RepositoryOptions,
  ): Promise<boolean> {
    const result = await this.accounts.updateOne(
      { session_id: sessionId, account_id: accountId, frozen: false },
      { $set: { frozen: true, updated_at: now() } },
      driverOptions(options),
    );
    return result.matchedCount > 0;
  }
}
