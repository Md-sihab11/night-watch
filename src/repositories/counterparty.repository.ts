import type { Collection, WithId } from 'mongodb';
import type { CounterpartyDocument } from '../db/documents.js';
import { COLLECTIONS } from '../db/collections.js';
import { isDuplicateKeyError } from '../db/errors.js';
import { driverOptions, now, type RepositoryOptions } from './common.js';

/**
 * counterparties repository (M3 §5) — fraud status of payees.
 *
 * PS §10.4: a FRAUD verdict on a TRANSFER marks its payee
 * (counterparty.account_id) a fraudster; "From then on,
 * counterparty.confirmed_fraud is true for every transfer to that payee.
 * A repeated verdict changes nothing more."
 *
 * Scope note: setting the flag is a repository primitive; *interpreting* an
 * ANALYST_VERDICT is a later milestone.
 */
export class CounterpartyRepository {
  private readonly counterparties: Collection<CounterpartyDocument>;

  constructor(collection: Collection<CounterpartyDocument>) {
    this.counterparties = collection;
  }

  async findByPayee(
    sessionId: string,
    payeeAccountId: string,
    options?: RepositoryOptions,
  ): Promise<WithId<CounterpartyDocument> | null> {
    return this.counterparties.findOne(
      { session_id: sessionId, payee_account_id: payeeAccountId },
      driverOptions(options),
    );
  }

  async isConfirmedFraud(
    sessionId: string,
    payeeAccountId: string,
    options?: RepositoryOptions,
  ): Promise<boolean> {
    const found = await this.counterparties.findOne(
      { session_id: sessionId, payee_account_id: payeeAccountId, confirmed_fraud: true },
      { ...driverOptions(options), projection: { _id: 1 } },
    );
    return found !== null;
  }

  /**
   * Sets confirmed_fraud = true, idempotently. Two atomic steps instead of
   * a racy read-then-write: (1) update the known document; (2) when it does
   * not exist yet, insert it — a duplicate key here means a concurrent call
   * already created it with the same (only-true) value, which is success.
   * The flag never returns to false within a night.
   */
  async markConfirmedFraud(
    sessionId: string,
    payeeAccountId: string,
    options?: RepositoryOptions,
  ): Promise<boolean> {
    const timestamp = now();
    const updated = await this.counterparties.updateOne(
      { session_id: sessionId, payee_account_id: payeeAccountId },
      { $set: { confirmed_fraud: true, updated_at: timestamp } },
      driverOptions(options),
    );
    if (updated.matchedCount > 0) return true;

    try {
      await this.counterparties.insertOne(
        {
          session_id: sessionId,
          payee_account_id: payeeAccountId,
          confirmed_fraud: true,
          created_at: timestamp,
          updated_at: timestamp,
        },
        driverOptions(options),
      );
      return true;
    } catch (error) {
      if (isDuplicateKeyError(error)) return true; // concurrent mark already won
      throw error;
    }
  }
}
