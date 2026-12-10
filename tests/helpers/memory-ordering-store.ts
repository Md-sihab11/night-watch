import type {
  EventAnswerBody,
  EventDocument,
  ProcessingStateDocument,
  SessionDocument,
  SessionStartEvent,
} from '../../src/db/documents.js';
import type { OrderingStore } from '../../src/ordering/store.js';
import type { NightEvent } from '../../src/validators/event.schemas.js';

/**
 * Deterministic in-memory double of OrderingStore (M4 §10: "use repository
 * mocks for fast deterministic unit tests"). Semantics mirror the MongoDB
 * implementation one-to-one — CAS guards, unique-seq inserts, owner-guarded
 * leases, gap-clock first-wins — so the engine's real logic runs unmodified.
 * This is a TEST DOUBLE only; production coordination is MongoDB atomic
 * updates (src/ordering/processing-state.repository.ts).
 */
export class MemoryOrderingStore implements OrderingStore {
  readonly sessions = new Map<string, SessionDocument>();
  readonly events = new Map<string, EventDocument>();
  readonly states = new Map<string, ProcessingStateDocument>();
  /** How many events were actually stored (insert-if-absent successes). */
  insertCount = 0;

  private key(sessionId: string, seq: number): string {
    return `${sessionId}#${seq}`;
  }

  async findSession(sessionId: string): Promise<SessionDocument | null> {
    return this.sessions.get(sessionId) ?? null;
  }

  async bootstrapSession(event: SessionStartEvent): Promise<void> {
    if (this.sessions.has(event.session_id)) return; // concurrent bootstrap lost the race — night exists
    this.sessions.set(event.session_id, {
      session_id: event.session_id,
      config: {
        night_start: new Date(event.config.night_start),
        night_end: new Date(event.config.night_end),
        hold_capacity_per_hour: event.config.hold_capacity_per_hour,
        gap_timeout_ms: event.config.gap_timeout_ms,
      },
      rules: event.config.rules,
      ended_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
  }

  async ensureState(sessionId: string): Promise<ProcessingStateDocument> {
    let state = this.states.get(sessionId);
    if (state === undefined) {
      state = {
        session_id: sessionId,
        next_seq: 1,
        gap_started_at: null,
        lease_owner: null,
        lease_expires_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      };
      this.states.set(sessionId, state);
    }
    return state;
  }

  async findEvent(sessionId: string, seq: number): Promise<EventDocument | null> {
    return this.events.get(this.key(sessionId, seq)) ?? null;
  }

  async insertEvent(event: NightEvent): Promise<boolean> {
    const key = this.key(event.session_id, event.seq);
    if (this.events.has(key)) return false; // unique (session_id, seq) index
    this.events.set(key, {
      session_id: event.session_id,
      seq: event.seq,
      type: event.type,
      ts: new Date(event.ts),
      payload: event,
      response: null,
      response_status: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    this.insertCount += 1;
    return true;
  }

  async recordAnswer(
    sessionId: string,
    seq: number,
    status: number,
    body: EventAnswerBody,
  ): Promise<boolean> {
    const doc = this.events.get(this.key(sessionId, seq));
    if (doc === undefined || doc.response !== null) return false; // CAS on response: null
    doc.response = body;
    doc.response_status = status;
    doc.updated_at = new Date();
    return true;
  }

  async tryAcquireLease(sessionId: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const state = await this.ensureState(sessionId);
    const free =
      state.lease_owner === null ||
      state.lease_expires_at === null ||
      state.lease_expires_at.getTime() < Date.now();
    if (!free && state.lease_owner !== ownerId) return false;
    state.lease_owner = ownerId;
    state.lease_expires_at = new Date(Date.now() + ttlMs);
    return true;
  }

  async renewLease(sessionId: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const state = this.states.get(sessionId);
    if (state === undefined || state.lease_owner !== ownerId) return false;
    state.lease_expires_at = new Date(Date.now() + ttlMs);
    return true;
  }

  async releaseLease(sessionId: string, ownerId: string): Promise<boolean> {
    const state = this.states.get(sessionId);
    if (state === undefined || state.lease_owner !== ownerId) return false;
    state.lease_owner = null;
    state.lease_expires_at = null;
    return true;
  }

  async markGapStarted(sessionId: string, expectedSeq: number): Promise<boolean> {
    const state = this.states.get(sessionId);
    if (state === undefined) return false;
    if (state.next_seq !== expectedSeq || state.gap_started_at !== null) return false;
    state.gap_started_at = new Date();
    return true;
  }

  async advanceCursor(sessionId: string, from: number, to: number): Promise<boolean> {
    const state = this.states.get(sessionId);
    if (state === undefined || state.next_seq !== from) return false; // CAS
    state.next_seq = to;
    state.gap_started_at = null;
    return true;
  }

  // ---- test helpers (not part of the OrderingStore contract) -------------

  /** Puts a live or expired foreign lease on the night's state document. */
  presetLease(sessionId: string, owner: string, expiresAt: Date): void {
    const state = this.states.get(sessionId);
    if (state === undefined) throw new Error('no state for session');
    state.lease_owner = owner;
    state.lease_expires_at = expiresAt;
  }

  state(sessionId: string): ProcessingStateDocument {
    const state = this.states.get(sessionId);
    if (state === undefined) throw new Error('no state for session');
    return state;
  }
}
