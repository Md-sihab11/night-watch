import type { Collection, InsertManyResult, WithId } from 'mongodb';
import type { LedgerEntryDocument, LedgerEntryInsert } from '../db/documents.js';
import { COLLECTIONS } from '../db/collections.js';
import { rethrowDuplicateKey } from '../db/errors.js';
import { driverOptions, now, type RepositoryOptions } from './common.js';

/**
 * ledger_entries repository (M3 §5) — append-only money history.
 *
 * PS §10.1 defines the two movements: money out debits, money in credits
 * (SALARY_CREDIT, REMITTANCE_IN, and the receiving side of an INTERNAL
 * transfer). PS §8.2's balance_after records the available balance of the
 * account after the event.
 *
 * Session isolation: filters always carry session_id; the unique
 * (session_id, seq, account_id, kind) index rejects double-recording the
 * same movement with DuplicateKeyError.
 *
 * Scope note: deciding *whether* money moves (the decision pipeline) is a
 * later milestone — this repository only records movements it is given.
 */
export class LedgerRepository {
  private readonly ledgerEntries: Collection<LedgerEntryDocument>;

  constructor(collection: Collection<LedgerEntryDocument>) {
    this.ledgerEntries = collection;
  }

  async insert(entry: LedgerEntryInsert, options?: RepositoryOptions): Promise<WithId<LedgerEntryDocument>> {
    const document: Omit<LedgerEntryDocument, '_id'> = { ...entry, created_at: now() };
    try {
      const result = await this.ledgerEntries.insertOne(document, driverOptions(options));
      return { ...document, _id: result.insertedId };
    } catch (error) {
      return rethrowDuplicateKey(COLLECTIONS.ledgerEntries, error);
    }
  }

  /**
   * Records several movements of one event (an INTERNAL transfer debits the
   * sender and credits the receiver — PS §10.1). Ordered: on a duplicate the
   * whole batch fails, so a transaction can retry cleanly.
   */
  async insertMany(
    entries: readonly LedgerEntryInsert[],
    options?: RepositoryOptions,
  ): Promise<InsertManyResult<LedgerEntryDocument>> {
    const documents = entries.map((entry) => ({ ...entry, created_at: now() }));
    try {
      return await this.ledgerEntries.insertMany(documents, driverOptions(options));
    } catch (error) {
      return rethrowDuplicateKey(COLLECTIONS.ledgerEntries, error);
    }
  }

  /** Every movement one event caused, in insertion order. */
  async findBySeq(sessionId: string, seq: number, options?: RepositoryOptions): Promise<Array<WithId<LedgerEntryDocument>>> {
    return this.ledgerEntries.find({ session_id: sessionId, seq }, driverOptions(options)).toArray();
  }

  /**
   * One account's history in event order (PS §2: "the history of everything
   * that has happened"). Served by the session prefix of the unique index —
   * a night's volume is bounded, so no extra index is created speculatively.
   */
  async findByAccount(
    sessionId: string,
    accountId: string,
    limit = 100,
    options?: RepositoryOptions,
  ): Promise<Array<WithId<LedgerEntryDocument>>> {
    return this.ledgerEntries
      .find({ session_id: sessionId, account_id: accountId }, driverOptions(options))
      .sort({ seq: 1 })
      .limit(limit)
      .toArray();
  }

  async existsForSeq(sessionId: string, seq: number, options?: RepositoryOptions): Promise<boolean> {
    const found = await this.ledgerEntries.findOne(
      { session_id: sessionId, seq },
      { ...driverOptions(options), projection: { _id: 1 } },
    );
    return found !== null;
  }
}
