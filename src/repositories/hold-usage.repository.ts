import type { Collection, WithId } from 'mongodb';
import type { HoldUsageDocument } from '../db/documents.js';
import { isDuplicateKeyError } from '../db/errors.js';
import { driverOptions, now, type RepositoryOptions } from './common.js';

/**
 * Hour bucket of a wire timestamp in Bangladesh time (UTC+06:00, no DST —
 * PS §7.2 fixes every timestamp to +06:00), formatted "YYYY-MM-DDTHH".
 *
 * PS §10.3: analysts take at most hold_capacity_per_hour holds "in each
 * hour, by the Dhaka clock, in which the held events happened".
 */
export function dhakaHourKey(wireTimestamp: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2})/.exec(wireTimestamp);
  if (match === null) {
    throw new Error(`Invalid wire timestamp for an hour key: ${wireTimestamp}`);
  }
  return match[1];
}

/**
 * hold_usage repository (M3 §5) — hourly analyst capacity accounting.
 *
 * Session isolation: filters always carry session_id; the unique
 * (session_id, hour_key) index gives each night its own counters.
 *
 * Scope note: tryConsumeCapacity is the atomic primitive the future hold
 * pipeline (PS §10.2 step 5) will call; this repository never decides
 * anything by itself.
 */
export class HoldUsageRepository {
  private readonly holdUsage: Collection<HoldUsageDocument>;

  constructor(collection: Collection<HoldUsageDocument>) {
    this.holdUsage = collection;
  }

  async getUsage(
    sessionId: string,
    hourKey: string,
    options?: RepositoryOptions,
  ): Promise<WithId<HoldUsageDocument> | null> {
    return this.holdUsage.findOne({ session_id: sessionId, hour_key: hourKey }, driverOptions(options));
  }

  async findBySession(sessionId: string, options?: RepositoryOptions): Promise<Array<WithId<HoldUsageDocument>>> {
    return this.holdUsage.find({ session_id: sessionId }, driverOptions(options)).sort({ hour_key: 1 }).toArray();
  }

  /**
   * Atomically consumes one unit of the hour's capacity and reports whether
   * it succeeded (PS §10.3: capacity never comes back during that hour, so
   * `used` only ever increases).
   *
   * The guard `{ used: { $lt: capacity } }` and the `$inc` execute as one
   * operation — concurrent HOLDs can never both pass a full hour.
   *
   * Call sequence (each path is atomic; no read-modify-write):
   * 1. conditional increment — the common case succeeds in one round trip;
   * 2. no match: either the hour has no document yet (insert it with
   *    used = 1) or it is full (the upsert's insert attempt hits the unique
   *    index → duplicate key → false);
   * 3. duplicate key from a concurrent insert → re-run the guarded
   *    increment without upsert for the definitive answer.
   *
   * capacity <= 0 needs no database round trip at all.
   */
  async tryConsumeCapacity(
    sessionId: string,
    hourKey: string,
    capacity: number,
    options?: RepositoryOptions,
  ): Promise<boolean> {
    if (!Number.isFinite(capacity) || capacity <= 0) return false;

    const guard = { session_id: sessionId, hour_key: hourKey, used: { $lt: capacity } };
    const increment = { $inc: { used: 1 }, $set: { updated_at: now() } };

    const first = await this.holdUsage.updateOne(guard, increment, driverOptions(options));
    if (first.matchedCount > 0) return true;

    try {
      const upserted = await this.holdUsage.updateOne(
        guard,
        { ...increment, $setOnInsert: { created_at: now() } },
        { ...driverOptions(options), upsert: true },
      );
      return upserted.matchedCount > 0 || upserted.upsertedId !== null;
    } catch (error) {
      // The hour document already exists (concurrent insert or a full hour
      // whose upsert attempt hit the unique index) — ask once more.
      if (!isDuplicateKeyError(error)) throw error;
      const retried = await this.holdUsage.updateOne(guard, increment, driverOptions(options));
      return retried.matchedCount > 0;
    }
  }
}
