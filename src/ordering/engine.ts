import { randomUUID } from 'node:crypto';
import type { EventAnswerBody, EventDocument, SessionDocument } from '../db/documents.js';
import type { NightEvent } from '../validators/event.schemas.js';
import { validateEvent } from '../validators/validate-event.js';
import { fingerprintEvent } from './fingerprint.js';
import type { OrderingStore } from './store.js';

/**
 * M4 — persistent event ordering & idempotency engine.
 *
 * One entry point, `engine.process(parsedBody)`, returns the exact HTTP
 * status and body for POST /decide (PS §6, §8.4). Everything it needs from
 * the outside world arrives through two ports — `OrderingStore` (MongoDB)
 * and `EventProcessor` (M5/M6 rules, M7 banking) — so the ordering logic is
 * verifiable without a live database while production stays fully atomic on
 * MongoDB.
 *
 * Guarantees (each one covered by tests/ordering.test.ts):
 * - validation first: a 400 is never stored and never consumes its seq
 *   (PS §8.4), so no state changes before M2 accepts the event;
 * - duplicates (same session_id + seq + payload, `received_at` may differ)
 *   replay the exact original status and body (PS §6);
 * - same seq + different payload → 409 PAYLOAD_MISMATCH;
 * - seq below the cursor without a stored event → 409 STALE_SEQ (PS §8.4);
 * - future seqs are persisted as pending and answered only in seq order —
 *   `received_at` never influences order (PS §7.2);
 * - a missing seq blocks at most `config.gap_timeout_ms` (1500 ms in every
 *   night, PS §6.2) measured on the SERVER clock from first notice, then the
 *   slot is given up and the night moves on — a later copy of it is
 *   STALE_SEQ (PS §6.2 "a late copy … arrives after its slot was given up");
 * - exactly one processing owner per session via a MongoDB lease; cursor
 *   advances are CAS-guarded and only happen after the answer is durable,
 *   so a crash can never silently skip a sequence or lose a pending event;
 * - 422 COMPILATION_FAILED is committed as a consumed sequence with its
 *   exact status and body, and duplicates get the same 422 (RL §1.8).
 *
 * Deliberately out of scope (later milestones): rule compilation, banking
 * decisions, holds, ledger, verdicts — those live behind EventProcessor.
 */

/** What a processor must return: a 200 answer, or 422 for a compile failure. */
export type ProcessorResult = { status: number; body: EventAnswerBody };

/** The injected business-processing port (M5/M6/M7). See contract above. */
export type EventProcessor = (
  event: NightEvent,
  context: { session: SessionDocument },
) => Promise<ProcessorResult>;

/** A resource error that must be rejected before the event is persisted. */
export type EventPreflight = (
  event: NightEvent,
  context: { session: SessionDocument },
) => Promise<{ status: 400; body: { error: 'UNKNOWN_ACCOUNT' } } | null>;

/** The engine's answer to one HTTP delivery: exact status + exact body. */
export type DeliveryResult = { status: number; body: unknown };

export type OrderingEngineOptions = {
  store: OrderingStore;
  processor: EventProcessor;
  preflight?: EventPreflight;
  /** Lease time-to-live; renewed before every processor call (M4 §5). */
  leaseTtlMs?: number;
  /** Idle poll interval while waiting for a hole to fill — never busy-waits. */
  pollIntervalMs?: number;
  /** Internal deadline; kept below the official 8 s HTTP budget (PS §6.2). */
  deadlineMs?: number;
};

export type OrderingEngine = {
  process(input: unknown): Promise<DeliveryResult>;
};

/** PS §6.2: the official gap timeout — used only if config lacks it. */
export const DEFAULT_GAP_TIMEOUT_MS = 1500;
const DEFAULT_LEASE_TTL_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const DEFAULT_DEADLINE_MS = 7000; // < 8000 ms official budget (PS §6.2)

export function createOrderingEngine(options: OrderingEngineOptions): OrderingEngine {
  const { store, processor } = options;
  const preflight = options.preflight;
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  const internalError = (): DeliveryResult => ({ status: 500, body: { error: 'INTERNAL_ERROR' } });

  const replay = (doc: EventDocument): DeliveryResult => ({
    status: doc.response_status ?? 200,
    body: doc.response,
  });

  /** 400/409 belong to the engine (PS §8.4) — a processor must never emit them. */
  const assertProcessable = (result: ProcessorResult): void => {
    if (result.status === 400 || result.status === 409) {
      throw new Error('EventProcessor must not return 400/409: those are engine-level answers (PS §8.4)');
    }
  };

  /** Runs `work` as the session's lease owner; null = lease was busy. */
  const withLease = async <T>(
    sessionId: string,
    work: (ownerId: string) => Promise<T>,
  ): Promise<T | null> => {
    const ownerId = randomUUID();
    const acquired = await store.tryAcquireLease(sessionId, ownerId, leaseTtlMs);
    if (!acquired) return null;
    try {
      return await work(ownerId);
    } finally {
      await store.releaseLease(sessionId, ownerId); // owner-guarded in the store
    }
  };

  /**
   * One lease hold: makes as much consecutive progress as the deadline
   * allows — give up an expired hole, advance past already-answered events,
   * process the next unanswered seq, then keep draining consecutive pending
   * events (M4 §6). Returns this delivery's answer, or null to keep waiting.
   */
  const drainRound = async (
    sessionId: string,
    ownerId: string,
    session: SessionDocument,
    ourSeq: number,
    gapMs: number,
    deadline: number,
  ): Promise<DeliveryResult | null> => {
    let ours: DeliveryResult | null = null;
    while (true) {
      if (Date.now() >= deadline) return ours;
      const state = await store.ensureState(sessionId);
      const nextEvent = await store.findEvent(sessionId, state.next_seq);

      if (nextEvent === null) {
        // The cursor's seq has not arrived (PS §6.2 gap handling).
        if (state.gap_started_at === null) {
          await store.markGapStarted(sessionId, state.next_seq); // first notice wins
          return ours;
        }
        if (Date.now() - state.gap_started_at.getTime() < gapMs) return ours; // still waiting
        const gaveUp = await store.advanceCursor(sessionId, state.next_seq, state.next_seq + 1);
        if (!gaveUp) continue; // CAS lost → re-read
        continue; // slot given up; drain whatever follows it
      }

      if (nextEvent.response !== null) {
        // Already answered but the cursor did not move (crash between the
        // answer and the advance): advance without re-processing.
        const moved = await store.advanceCursor(sessionId, nextEvent.seq, nextEvent.seq + 1);
        if (!moved) continue;
        continue;
      }

      await store.renewLease(sessionId, ownerId, leaseTtlMs); // extend before the slow part
      const result = await processor(nextEvent.payload, { session });
      assertProcessable(result);
      const answered = await store.recordAnswer(sessionId, nextEvent.seq, result.status, result.body);
      if (!answered) {
        const check = await store.findEvent(sessionId, nextEvent.seq);
        if (check === null || check.response === null) return ours; // never advance past an unanswered seq
      }
      await store.advanceCursor(sessionId, nextEvent.seq, nextEvent.seq + 1);
      if (nextEvent.seq === ourSeq) ours = { status: result.status, body: result.body };
      // keep draining consecutive pending events inside this lease hold
    }
  };

  const process = async (input: unknown): Promise<DeliveryResult> => {
    // 1. Validation BEFORE any persistence: a 400 stores nothing and does
    //    not take its seq's turn (PS §8.4).
    const validation = validateEvent(input);
    if (!validation.ok) return { status: 400, body: { error: validation.code } };
    const event = validation.event;
    const sessionId = event.session_id;

    // 2. The night must exist (PS §8.4 UNKNOWN_SESSION). The very first
    //    event bootstraps it — session + accounts in one transaction (M3).
    let session = await store.findSession(sessionId);
    if (session === null) {
      if (event.type !== 'SESSION_START' || event.seq !== 1) {
        return { status: 400, body: { error: 'UNKNOWN_SESSION' } };
      }
      await store.bootstrapSession(event);
      session = await store.findSession(sessionId);
      if (session === null) return internalError();
    }
    const activeSession: SessionDocument = session;

    const configuredGap = activeSession.config.gap_timeout_ms;
    const gapMs = Number.isFinite(configuredGap) && configuredGap > 0 ? configuredGap : DEFAULT_GAP_TIMEOUT_MS;
    await store.ensureState(sessionId);
    const deadline = Date.now() + deadlineMs;
    const fingerprint = fingerprintEvent(event);

    // 3. Classify against the stored event: STALE_SEQ / PAYLOAD_MISMATCH /
    //    exact replay / first delivery (persist as pending or at cursor).
    let stored = await store.findEvent(sessionId, event.seq);
    if (stored === null) {
      const state = await store.ensureState(sessionId);
      if (event.seq < state.next_seq) return { status: 409, body: { error: 'STALE_SEQ' } };
      const preflightFailure = await preflight?.(event, { session: activeSession });
      if (preflightFailure !== undefined && preflightFailure !== null) return preflightFailure;
      const inserted = await store.insertEvent(event);
      if (!inserted) {
        stored = await store.findEvent(sessionId, event.seq); // concurrent writer won
        if (stored === null) return internalError();
      }
    }
    if (stored !== null) {
      if (fingerprintEvent(stored.payload) !== fingerprint) {
        return { status: 409, body: { error: 'PAYLOAD_MISMATCH' } };
      }
      if (stored.response !== null) return replay(stored); // duplicate → exact original answer
    }

    // Defensive: the cursor can never pass an unanswered stored event (the
    // give-up path re-checks existence under the lease), but answer rather
    // than spin if that invariant is ever violated.
    const initialState = await store.ensureState(sessionId);
    if (event.seq < initialState.next_seq) {
      const answer = await withLease(sessionId, async () => {
        const doc = await store.findEvent(sessionId, event.seq);
        if (doc === null) return { status: 409, body: { error: 'STALE_SEQ' } } as DeliveryResult;
        if (doc.response !== null) return replay(doc);
        const result = await processor(doc.payload, { session: activeSession });
        assertProcessable(result);
        await store.recordAnswer(sessionId, doc.seq, result.status, result.body);
        return { status: result.status, body: result.body };
      });
      return answer ?? internalError();
    }

    // 4. Wait/hold loop: no busy waiting — each pass either makes durable
    //    progress under the lease or sleeps briefly (PS §12: answered within
    //    8 s including events we hold back; our internal budget is 7 s).
    while (true) {
      const current = await store.findEvent(sessionId, event.seq);
      if (current !== null && current.response !== null) return replay(current);
      if (Date.now() >= deadline) return internalError();

      const state = await store.ensureState(sessionId);
      const nextEvent = await store.findEvent(sessionId, state.next_seq);

      let worthAcquiring = false;
      if (nextEvent !== null) {
        worthAcquiring = true; // process it / advance past it
      } else if (state.gap_started_at === null) {
        await store.markGapStarted(sessionId, state.next_seq); // atomic, first notice wins
      } else if (Date.now() - state.gap_started_at.getTime() >= gapMs) {
        worthAcquiring = true; // the hole expired — give the slot up
      }

      if (worthAcquiring) {
        const outcome = await withLease(sessionId, (ownerId) =>
          drainRound(sessionId, ownerId, activeSession, event.seq, gapMs, deadline),
        );
        if (outcome !== null) return outcome;
      }
      await sleep(pollIntervalMs);
    }
  };

  return { process };
}
