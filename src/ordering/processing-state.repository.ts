import type { Collection, WithId } from 'mongodb';
import type { ProcessingStateDocument } from '../db/documents.js';
import { isDuplicateKeyError } from '../db/errors.js';
import { driverOptions, now, type RepositoryOptions } from '../repositories/common.js';

/**
 * processing_states repository (M4 §5 — persistent lease, session cursor).
 *
 * This is the ONLY writer of `next_seq`. Every mutation is a single atomic
 * findOneAndUpdate/updateOne with a guard — never read-modify-write — so it
 * stays correct across concurrent requests and separate serverless instances:
 * MongoDB, not process memory, is the source of truth.
 *
 * Cursor rule: `next_seq` advances only from its expected old value (CAS)
 * and only under the session lease (the engine enforces the lease; the CAS
 * is the second line of defence). A crashed worker therefore never silently
 * skips a sequence: the cursor simply stays where the last durable answer was.
 */
export class ProcessingStateRepository {
  private readonly states: Collection<ProcessingStateDocument>;

  constructor(collection: Collection<ProcessingStateDocument>) {
    this.states = collection;
  }

  /**
   * The night's state document, created on first use with cursor = 1
   * (PS §6: seq = 1 is the first event). A concurrent creator hits the
   * unique session_id index; the loser reads the winner's document.
   */
  async getOrCreate(sessionId: string, options?: RepositoryOptions): Promise<WithId<ProcessingStateDocument>> {
    const existing = await this.states.findOne({ session_id: sessionId }, driverOptions(options));
    if (existing !== null) return existing;

    const timestamp = now();
    try {
      const result = await this.states.insertOne(
        {
          session_id: sessionId,
          next_seq: 1,
          gap_started_at: null,
          lease_owner: null,
          lease_expires_at: null,
          created_at: timestamp,
          updated_at: timestamp,
        },
        driverOptions(options),
      );
      return {
        _id: result.insertedId,
        session_id: sessionId,
        next_seq: 1,
        gap_started_at: null,
        lease_owner: null,
        lease_expires_at: null,
        created_at: timestamp,
        updated_at: timestamp,
      };
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const winner = await this.states.findOne({ session_id: sessionId }, driverOptions(options));
      if (winner === null) throw error;
      return winner;
    }
  }

  async find(sessionId: string, options?: RepositoryOptions): Promise<WithId<ProcessingStateDocument> | null> {
    return this.states.findOne({ session_id: sessionId }, driverOptions(options));
  }

  /**
   * Atomic lease acquisition (M4 §5): succeeds only while the lease is free
   * (never taken) or expired (stale owner recovery), or already held by the
   * same owner (re-entrant acquire). One findOneAndUpdate, so two workers
   * racing for one session can never both win.
   */
  async tryAcquireLease(
    sessionId: string,
    ownerId: string,
    ttlMs: number,
    options?: RepositoryOptions,
  ): Promise<boolean> {
    const at = now();
    const result = await this.states.updateOne(
      {
        session_id: sessionId,
        $or: [
          { lease_expires_at: null },
          { lease_expires_at: { $lt: at } },
          { lease_owner: ownerId },
        ],
      },
      {
        $set: {
          lease_owner: ownerId,
          lease_expires_at: new Date(at.getTime() + ttlMs),
          updated_at: at,
        },
      },
      driverOptions(options),
    );
    return result.matchedCount > 0;
  }

  /**
   * Extends an owned lease (safe renewal): only while this owner still holds
   * it — a renewal after expiry/steal silently fails instead of corrupting
   * the new owner's lease.
   */
  async renewLease(
    sessionId: string,
    ownerId: string,
    ttlMs: number,
    options?: RepositoryOptions,
  ): Promise<boolean> {
    const at = now();
    const result = await this.states.updateOne(
      { session_id: sessionId, lease_owner: ownerId },
      { $set: { lease_expires_at: new Date(at.getTime() + ttlMs), updated_at: at } },
      driverOptions(options),
    );
    return result.matchedCount > 0;
  }

  /**
   * Releases the lease ONLY for its owner (guard includes lease_owner) —
   * a late release from a worker whose lease already expired cannot free
   * the new owner's lease. Releasing an already-free lease is a harmless
   * no-op (matchedCount 0 → false).
   */
  async releaseLease(sessionId: string, ownerId: string, options?: RepositoryOptions): Promise<boolean> {
    const result = await this.states.updateOne(
      { session_id: sessionId, lease_owner: ownerId },
      { $set: { lease_owner: null, lease_expires_at: null, updated_at: now() } },
      driverOptions(options),
    );
    return result.matchedCount > 0;
  }

  /**
   * Starts the gap clock for `expectedSeq` (server-side receive time).
   * The first starter wins: a filter on `gap_started_at: null` means a
   * concurrent request cannot reset the clock — the gap timeout is measured
   * from when the hole was FIRST noticed (PS §6.2: 1500 ms).
   */
  async markGapStarted(sessionId: string, expectedSeq: number, options?: RepositoryOptions): Promise<boolean> {
    const result = await this.states.updateOne(
      { session_id: sessionId, next_seq: expectedSeq, gap_started_at: null },
      { $set: { gap_started_at: now(), updated_at: now() } },
      driverOptions(options),
    );
    return result.matchedCount > 0;
  }

  /**
   * Advances the cursor with a compare-and-swap on its current value.
   * Returns false when someone else already moved it (the caller re-reads).
   * The `from` guard is what makes "advance exactly once, from the expected
   * seq" hold under concurrency.
   */
  async advanceCursor(
    sessionId: string,
    from: number,
    to: number,
    options?: RepositoryOptions,
  ): Promise<boolean> {
    const result = await this.states.updateOne(
      { session_id: sessionId, next_seq: from },
      { $set: { next_seq: to, gap_started_at: null, updated_at: now() } },
      driverOptions(options),
    );
    return result.matchedCount > 0;
  }
}
