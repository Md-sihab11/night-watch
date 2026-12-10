import type {
  EventAnswerBody,
  EventDocument,
  ProcessingStateDocument,
  SessionDocument,
  SessionStartEvent,
} from '../db/documents.js';
import { isDuplicateKeyError } from '../db/errors.js';
import type { NightEvent } from '../validators/event.schemas.js';
import { EventRepository } from '../repositories/event.repository.js';
import { SessionRepository } from '../repositories/session.repository.js';
import { ProcessingStateRepository } from './processing-state.repository.js';
import { initializeSession } from '../repositories/session-init.js';

/**
 * Persistence port of the ordering engine (M4 §1, §8).
 *
 * The engine talks ONLY to this interface, which is why it can be verified
 * with deterministic repository doubles (M4 §10) while production uses the
 * MongoDB implementation below — every method is one atomic driver operation
 * (guarded findOneAndUpdate / unique-index insert), never read-modify-write.
 *
 * `MongoOrderingStore` reuses the existing M3 repositories; it adds no new
 * query behaviour to them.
 */
export interface OrderingStore {
  /** The night's session document, or null when it does not exist yet. */
  findSession(sessionId: string): Promise<SessionDocument | null>;
  /**
   * Creates the night and its accounts from a SESSION_START (M3 §7.7,
   * one transaction). A concurrent bootstrap losing the unique-index race is
   * NOT an error — the night exists either way.
   */
  bootstrapSession(event: SessionStartEvent): Promise<void>;
  /** The night's cursor/lease document, created with cursor = 1 on first use. */
  ensureState(sessionId: string): Promise<ProcessingStateDocument>;
  /** The stored event at (session, seq), or null. */
  findEvent(sessionId: string, seq: number): Promise<EventDocument | null>;
  /** Insert-if-absent: true = stored now, false = that seq already exists. */
  insertEvent(event: NightEvent): Promise<boolean>;
  /** Stores the exact status+body under the seq exactly once (CAS on response:null). */
  recordAnswer(sessionId: string, seq: number, status: number, body: EventAnswerBody): Promise<boolean>;
  /** Atomic lease acquire: free / expired / already-mine. */
  tryAcquireLease(sessionId: string, ownerId: string, ttlMs: number): Promise<boolean>;
  /** Owner-guarded lease renewal. */
  renewLease(sessionId: string, ownerId: string, ttlMs: number): Promise<boolean>;
  /** Owner-guarded lease release. */
  releaseLease(sessionId: string, ownerId: string): Promise<boolean>;
  /** Starts the gap clock once (first notice of the hole wins). */
  markGapStarted(sessionId: string, expectedSeq: number): Promise<boolean>;
  /** CAS cursor advance: only from the expected value. */
  advanceCursor(sessionId: string, from: number, to: number): Promise<boolean>;
}

/**
 * Production store: the M3 repositories plus the M4 processing-state
 * repository, all on the shared connection pool. Duplicate-key outcomes are
 * translated into the semantic answers the engine needs (insert-vs-duplicate,
 * bootstrap race), never swallowed silently.
 */
export class MongoOrderingStore implements OrderingStore {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly events: EventRepository,
    private readonly states: ProcessingStateRepository,
  ) {}

  findSession(sessionId: string): Promise<SessionDocument | null> {
    return this.sessions.findBySessionId(sessionId);
  }

  async bootstrapSession(event: SessionStartEvent): Promise<void> {
    try {
      await initializeSession({ session_id: event.session_id, config: event.config });
    } catch (error) {
      // Another instance bootstrapped the same night first: the unique
      // session_id index decided — the night exists, so this is success.
      if (!isDuplicateKeyError(error)) throw error;
    }
  }

  ensureState(sessionId: string): Promise<ProcessingStateDocument> {
    return this.states.getOrCreate(sessionId);
  }

  findEvent(sessionId: string, seq: number): Promise<EventDocument | null> {
    return this.events.findBySeq(sessionId, seq);
  }

  async insertEvent(event: NightEvent): Promise<boolean> {
    try {
      await this.events.insert(event);
      return true;
    } catch (error) {
      if (isDuplicateKeyError(error)) return false;
      throw error;
    }
  }

  async recordAnswer(
    sessionId: string,
    seq: number,
    status: number,
    body: EventAnswerBody,
  ): Promise<boolean> {
    return (await this.events.recordAnswer(sessionId, seq, status, body)) !== null;
  }

  tryAcquireLease(sessionId: string, ownerId: string, ttlMs: number): Promise<boolean> {
    return this.states.tryAcquireLease(sessionId, ownerId, ttlMs);
  }

  renewLease(sessionId: string, ownerId: string, ttlMs: number): Promise<boolean> {
    return this.states.renewLease(sessionId, ownerId, ttlMs);
  }

  releaseLease(sessionId: string, ownerId: string): Promise<boolean> {
    return this.states.releaseLease(sessionId, ownerId);
  }

  markGapStarted(sessionId: string, expectedSeq: number): Promise<boolean> {
    return this.states.markGapStarted(sessionId, expectedSeq);
  }

  advanceCursor(sessionId: string, from: number, to: number): Promise<boolean> {
    return this.states.advanceCursor(sessionId, from, to);
  }
}
