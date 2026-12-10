import type { Collection, WithId } from 'mongodb';
import type { EventDocument, EventAnswerBody, StoredResponse } from '../db/documents.js';
import type { NightEvent } from '../validators/event.schemas.js';
import { COLLECTIONS } from '../db/collections.js';
import { rethrowDuplicateKey } from '../db/errors.js';
import { driverOptions, now, type RepositoryOptions } from './common.js';

/** Wire timestamps are exact instants (M2 guarantees the format). */
function parseWireTimestamp(value: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid wire timestamp: ${value}`);
  }
  return parsed;
}

/**
 * events repository (M3 §3).
 *
 * Session isolation: filters always carry session_id; seq is only ever
 * queried inside its own night (PS §6: nights are fully isolated).
 *
 * Scope note: this collection stores and retrieves events. Sequence
 * ordering, buffering, gap timeout and duplicate *deciding* are later
 * milestones — M3 only provides the primitives they will build on.
 */
export class EventRepository {
  private readonly events: Collection<EventDocument>;

  constructor(collection: Collection<EventDocument>) {
    this.events = collection;
  }

  /**
   * Stores one M2-validated event with `response: null` (not answered yet).
   * The (session_id, seq) unique index turns a repeated insert of the same
   * seq into DuplicateKeyError — PS §6's duplicate rule is enforced by the
   * database, never by a read-then-write race.
   */
  async insert(event: NightEvent, options?: RepositoryOptions): Promise<WithId<EventDocument>> {
    const timestamp = now();
    const document: Omit<EventDocument, '_id'> = {
      session_id: event.session_id,
      seq: event.seq,
      type: event.type,
      ts: parseWireTimestamp(event.ts),
      payload: event,
      response: null,
      response_status: null,
      created_at: timestamp,
      updated_at: timestamp,
    };
    try {
      const result = await this.events.insertOne(document, driverOptions(options));
      return { ...document, _id: result.insertedId };
    } catch (error) {
      return rethrowDuplicateKey(COLLECTIONS.events, error);
    }
  }

  async findBySeq(sessionId: string, seq: number, options?: RepositoryOptions): Promise<WithId<EventDocument> | null> {
    return this.events.findOne({ session_id: sessionId, seq }, driverOptions(options));
  }

  async exists(sessionId: string, seq: number, options?: RepositoryOptions): Promise<boolean> {
    const found = await this.events.findOne(
      { session_id: sessionId, seq },
      { ...driverOptions(options), projection: { _id: 1 } },
    );
    return found !== null;
  }

  /**
   * Stores the response under its seq exactly once (PS §10.2 step 7: "store
   * the response under its seq"). The `response: null` filter is the atomic
   * guard: a second call returns null and the already-stored response stays
   * untouched — the primitive PS §6 requires for duplicate deliveries.
   * Returns the updated document, or null when the event is missing or was
   * already answered.
   */
  async recordResponse(
    sessionId: string,
    seq: number,
    response: StoredResponse,
    options?: RepositoryOptions,
  ): Promise<WithId<EventDocument> | null> {
    return this.events.findOneAndUpdate(
      { session_id: sessionId, seq, response: null },
      { $set: { response, updated_at: now() } },
      { ...driverOptions(options), returnDocument: 'after' },
    );
  }

  /**
   * M4: caches the EXACT HTTP status and body under the seq, exactly once.
   *
   * Same atomic guard as recordResponse (`response: null`), but stores any
   * answer body — a 200 StoredResponse or a 422 {"error":"COMPILATION_FAILED"}
   * (PS §8.4 / RL §1.8: a duplicate of a 422 gets the same 422). Status and
   * code are both graded (PS §8.4), so the status travels with the body.
   *
   * Returns the updated document, or null if the event is missing or was
   * already answered (the caller replays the stored answer instead).
   */
  async recordAnswer(
    sessionId: string,
    seq: number,
    status: number,
    body: EventAnswerBody,
    options?: RepositoryOptions,
  ): Promise<WithId<EventDocument> | null> {
    return this.events.findOneAndUpdate(
      { session_id: sessionId, seq, response: null },
      { $set: { response: body, response_status: status, updated_at: now() } },
      { ...driverOptions(options), returnDocument: 'after' },
    );
  }
}
