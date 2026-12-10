import type { Collection, Filter, UpdateFilter, WithId } from 'mongodb';
import type { SessionCreateInput, SessionDocument, SessionRuleset } from '../db/documents.js';
import { COLLECTIONS } from '../db/collections.js';
import { rethrowDuplicateKey } from '../db/errors.js';
import { driverOptions, now, type RepositoryOptions } from './common.js';

/**
 * sessions repository (M3 §4).
 *
 * Session isolation: every filter carries session_id — a night can only ever
 * read or update its own session document.
 */
export class SessionRepository {
  private readonly sessions: Collection<SessionDocument>;

  constructor(collection: Collection<SessionDocument>) {
    this.sessions = collection;
  }

  /**
   * Stores a new night (PS §6: one session_id per night). A second
   * SESSION_START for the same session_id surfaces as DuplicateKeyError —
   * the unique index is the arbiter, not a read-then-write check.
   */
  async create(input: SessionCreateInput, options?: RepositoryOptions): Promise<WithId<SessionDocument>> {
    const timestamp = now();
    const document: Omit<SessionDocument, '_id'> = {
      session_id: input.session_id,
      config: input.config,
      rules: input.rules,
      ended_at: null,
      created_at: timestamp,
      updated_at: timestamp,
    };
    try {
      const result = await this.sessions.insertOne(document, driverOptions(options));
      return { ...document, _id: result.insertedId };
    } catch (error) {
      return rethrowDuplicateKey(COLLECTIONS.sessions, error);
    }
  }

  async findBySessionId(sessionId: string, options?: RepositoryOptions): Promise<WithId<SessionDocument> | null> {
    return this.sessions.findOne({ session_id: sessionId }, driverOptions(options));
  }

  async exists(sessionId: string, options?: RepositoryOptions): Promise<boolean> {
    const found = await this.sessions.findOne(
      { session_id: sessionId },
      { ...driverOptions(options), projection: { _id: 1 } },
    );
    return found !== null;
  }

  /**
   * Atomic conditional update: only applies while `condition` still holds
   * (e.g. `ended_at: null`), scoped to the session. Returns the updated
   * document, or null when the condition no longer matches — the caller must
   * treat null as "someone else already changed it".
   */
  async conditionalUpdate(
    sessionId: string,
    condition: Filter<SessionDocument>,
    update: UpdateFilter<SessionDocument>,
    options?: RepositoryOptions,
  ): Promise<WithId<SessionDocument> | null> {
    const result = await this.sessions.findOneAndUpdate(
      { ...condition, session_id: sessionId },
      { ...update, $set: { ...(update.$set ?? {}), updated_at: now() } },
      { ...driverOptions(options), returnDocument: 'after' },
    );
    return result;
  }

  /** Marks the night finished (PS §6: seq = N is SESSION_END). Once only. */
  async markEnded(sessionId: string, at: Date, options?: RepositoryOptions): Promise<boolean> {
    const result = await this.sessions.updateOne(
      { session_id: sessionId, ended_at: null },
      { $set: { ended_at: at, updated_at: now() } },
      driverOptions(options),
    );
    return result.matchedCount > 0;
  }

  /** Replaces the live ruleset wholesale (PS §7.3 RULES_UPDATE semantics). */
  async updateRules(sessionId: string, rules: SessionRuleset, options?: RepositoryOptions): Promise<boolean> {
    const result = await this.sessions.updateOne(
      { session_id: sessionId },
      { $set: { rules, updated_at: now() } },
      driverOptions(options),
    );
    return result.matchedCount > 0;
  }
}
