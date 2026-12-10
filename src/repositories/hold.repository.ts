import type { Collection, WithId } from 'mongodb';
import type { HoldDocument, HoldInsert, HoldStatus } from '../db/documents.js';
import { COLLECTIONS } from '../db/collections.js';
import { rethrowDuplicateKey } from '../db/errors.js';
import { driverOptions, now, type RepositoryOptions } from './common.js';

/** The two final outcomes an analyst verdict can produce (PS §10.4). */
export type ResolvedHoldStatus = Extract<HoldStatus, 'CAPTURED' | 'RELEASED'>;

/**
 * holds repository (M3 §5).
 *
 * Session isolation: every filter carries session_id — a verdict from one
 * night can never resolve another night's hold.
 *
 * Scope note: this repository stores reservations and flips their status
 * atomically. Deciding to hold, moving money on capture/release and analyst
 * verdict *processing* are later milestones.
 */
export class HoldRepository {
  private readonly holds: Collection<HoldDocument>;

  constructor(collection: Collection<HoldDocument>) {
    this.holds = collection;
  }

  /**
   * Opens a reservation for a held money event (PS §10.1: HOLD reserves the
   * amount). Unique (session_id, ref_seq): one hold per held event —
   * a repeated insert surfaces as DuplicateKeyError.
   */
  async insert(input: HoldInsert, options?: RepositoryOptions): Promise<WithId<HoldDocument>> {
    const timestamp = now();
    const document: Omit<HoldDocument, '_id'> = {
      session_id: input.session_id,
      ref_seq: input.ref_seq,
      account_id: input.account_id,
      amount: input.amount,
      status: 'OPEN',
      opened_at: timestamp,
      resolved_at: null,
      resolved_by_seq: null,
      created_at: timestamp,
      updated_at: timestamp,
    };
    try {
      const result = await this.holds.insertOne(document, driverOptions(options));
      return { ...document, _id: result.insertedId };
    } catch (error) {
      return rethrowDuplicateKey(COLLECTIONS.holds, error);
    }
  }

  async findByRefSeq(sessionId: string, refSeq: number, options?: RepositoryOptions): Promise<WithId<HoldDocument> | null> {
    return this.holds.findOne({ session_id: sessionId, ref_seq: refSeq }, driverOptions(options));
  }

  /** The hold a verdict may still act on (PS §10.4: "the hold is still open"). */
  async findOpen(sessionId: string, refSeq: number, options?: RepositoryOptions): Promise<WithId<HoldDocument> | null> {
    return this.holds.findOne({ session_id: sessionId, ref_seq: refSeq, status: 'OPEN' }, driverOptions(options));
  }

  async exists(sessionId: string, refSeq: number, options?: RepositoryOptions): Promise<boolean> {
    const found = await this.holds.findOne(
      { session_id: sessionId, ref_seq: refSeq },
      { ...driverOptions(options), projection: { _id: 1 } },
    );
    return found !== null;
  }

  /**
   * Atomic OPEN → CAPTURED/RELEASED transition (PS §10.4). The `status:
   * 'OPEN'` guard makes resolution exactly-once: the first verdict wins and
   * every later attempt returns null ("A repeated verdict changes nothing
   * more"). Returns the resolved document, or null when the hold was missing
   * or already resolved.
   */
  async compareAndResolve(
    sessionId: string,
    refSeq: number,
    to: ResolvedHoldStatus,
    resolvedBySeq: number,
    at: Date,
    options?: RepositoryOptions,
  ): Promise<WithId<HoldDocument> | null> {
    return this.holds.findOneAndUpdate(
      { session_id: sessionId, ref_seq: refSeq, status: 'OPEN' },
      {
        $set: {
          status: to,
          resolved_at: at,
          resolved_by_seq: resolvedBySeq,
          updated_at: now(),
        },
      },
      { ...driverOptions(options), returnDocument: 'after' },
    );
  }
}
