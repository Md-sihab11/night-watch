import { describe, expect, it } from 'vitest';
import type { SessionDocument, SessionStartEvent, StoredResponse } from '../src/db/documents.js';
import {
  createOrderingEngine,
  type EventProcessor,
  type OrderingEngine,
  type OrderingEngineOptions,
  type ProcessorResult,
} from '../src/ordering/engine.js';
import type { NightEvent } from '../src/validators/event.schemas.js';
import { MemoryOrderingStore } from './helpers/memory-ordering-store.js';

/**
 * M4 §10 — engine scenario tests A–N against the in-memory OrderingStore
 * double (repository-mock style, deterministic, no database).
 *
 * Honest scope: these verify the engine's ordering/idempotency/lease/gap
 * LOGIC. Distributed cross-worker behaviour on real MongoDB is covered by
 * the atomic operations in src/ordering/processing-state.repository.ts and
 * needs a replica set to demonstrate end-to-end — not claimed here.
 */

const SESSION = 'S-M4-01';
const OTHER_SESSION = 'S-M4-02';
const LATE = '2026-12-10T23:59:59+06:00';

type EndEvent = Extract<NightEvent, { type: 'SESSION_END' }>;

function wire(seq: number): string {
  return `2026-12-10T23:00:${String(seq % 60).padStart(2, '0')}+06:00`;
}

function endEvent(seq: number, sessionId = SESSION, receivedAt = LATE): EndEvent {
  return { session_id: sessionId, seq, type: 'SESSION_END', ts: wire(seq), received_at: receivedAt };
}

function startEvent(sessionId = SESSION, gapTimeoutMs = 1500): SessionStartEvent {
  return {
    session_id: sessionId,
    seq: 1,
    type: 'SESSION_START',
    ts: wire(1),
    received_at: LATE,
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5,
      gap_timeout_ms: gapTimeoutMs,
      accounts: [{ account_id: 'A-113', customer_id: 'C-113', balance: 80000 }],
      rules: {
        version: 'R-1',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [{ id: 'R-1', priority: 1, enabled: true, text: 'Approve everything not otherwise matched.' }],
      },
    },
  };
}

function answer(seq: number): StoredResponse {
  return { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [`R-${seq}`], actions: [] };
}

type Harness = {
  store: MemoryOrderingStore;
  calls: NightEvent[];
  engine: OrderingEngine;
  processorCallsFor: (seq: number) => number;
};

function harness(
  options: { processor?: EventProcessor; engine?: Partial<OrderingEngineOptions> } = {},
): Harness {
  const store = new MemoryOrderingStore();
  const calls: NightEvent[] = [];
  const custom = options.processor;
  const processor: EventProcessor = async (event, context) => {
    calls.push(event);
    if (custom !== undefined) return custom(event, context);
    return { status: 200, body: answer(event.seq) };
  };
  const engine = createOrderingEngine({ store, processor, ...options.engine });
  return {
    store,
    calls,
    engine,
    processorCallsFor: (seq: number) => calls.filter((event) => event.seq === seq).length,
  };
}

async function startNight(h: Harness, sessionId = SESSION, gapTimeoutMs = 1500): Promise<void> {
  const result = await h.engine.process(startEvent(sessionId, gapTimeoutMs));
  expect(result.status).toBe(200);
}

// ---------------------------------------------------------------------------
// bootstrap + A: sequential processing
// ---------------------------------------------------------------------------

describe('M4 engine: bootstrap and sequential processing', () => {
  it('bootstraps the night from SESSION_START and persists it', async () => {
    const h = harness();
    const result = await h.engine.process(startEvent());

    expect(result).toEqual({ status: 200, body: answer(1) });
    const session: SessionDocument | undefined = h.store.sessions.get(SESSION);
    expect(session).toBeDefined();
    expect(session?.config.night_start).toBeInstanceOf(Date);
    expect(session?.config.gap_timeout_ms).toBe(1500);
    const stored = await h.store.findEvent(SESSION, 1);
    expect(stored?.type).toBe('SESSION_START');
    expect(stored?.response_status).toBe(200);
    expect(h.store.state(SESSION).next_seq).toBe(2);
  });

  it('A: processes sequential events in seq order with exact answers', async () => {
    const h = harness();
    await startNight(h);

    const r2 = await h.engine.process(endEvent(2));
    const r3 = await h.engine.process(endEvent(3));

    expect(r2).toEqual({ status: 200, body: answer(2) });
    expect(r3).toEqual({ status: 200, body: answer(3) });
    expect(h.calls.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(h.store.state(SESSION).next_seq).toBe(4);
    expect(h.store.events.size).toBe(3);
  });

  it('rejects events for a night that never started (400 UNKNOWN_SESSION)', async () => {
    const h = harness();
    const result = await h.engine.process(endEvent(5, OTHER_SESSION));
    expect(result).toEqual({ status: 400, body: { error: 'UNKNOWN_SESSION' } });
    expect(h.store.events.size).toBe(0);
    expect(h.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// B + J: out-of-order buffering and consecutive draining
// ---------------------------------------------------------------------------

describe('M4 engine: out-of-order delivery and draining', () => {
  it('B: holds a future seq, then answers every buffered event in seq order', async () => {
    const h = harness();
    await startNight(h);
    await h.store.insertEvent(endEvent(3)); // buffered out-of-order arrivals
    await h.store.insertEvent(endEvent(4));

    const held4 = h.engine.process(endEvent(4)); // request is held back (PS §12)
    const r2 = await h.engine.process(endEvent(2)); // the missing seq arrives
    const r4 = await held4;

    expect(r2).toEqual({ status: 200, body: answer(2) });
    expect(r4).toEqual({ status: 200, body: answer(4) });
    expect(h.calls.map((event) => event.seq)).toEqual([1, 2, 3, 4]); // strict order
    expect(h.store.state(SESSION).next_seq).toBe(5);
    expect((await h.store.findEvent(SESSION, 4))?.response_status).toBe(200);
  });

  it('J: drains consecutive pending events inside ONE lease hold', async () => {
    const h = harness();
    await startNight(h);
    await h.store.insertEvent(endEvent(3));
    await h.store.insertEvent(endEvent(4));

    const releases: number[] = [];
    const originalRelease = h.store.releaseLease.bind(h.store);
    h.store.releaseLease = async (sessionId, ownerId) => {
      releases.push(h.store.state(sessionId).next_seq);
      return originalRelease(sessionId, ownerId);
    };

    const r2 = await h.engine.process(endEvent(2));

    expect(r2.status).toBe(200);
    // First (only) lease release already saw the cursor past 2, 3 and 4 —
    // they were processed consecutively without giving the lease away.
    expect(releases[0]).toBe(5);
    expect(h.calls.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
  });
});

// ---------------------------------------------------------------------------
// C + G: gap timeout and STALE_SEQ
// ---------------------------------------------------------------------------

describe('M4 engine: gap timeout (PS §6.2)', () => {
  it('C: waits at most config.gap_timeout_ms for a missing seq, then gives the slot up', async () => {
    const h = harness();
    await startNight(h, SESSION, 80); // fast gap for the test; 1500 verified below

    const startedAt = Date.now();
    const r3 = await h.engine.process(endEvent(3));
    const elapsed = Date.now() - startedAt;

    expect(r3).toEqual({ status: 200, body: answer(3) });
    expect(elapsed).toBeGreaterThanOrEqual(70); // held ~one gap, not instantly
    expect(elapsed).toBeLessThan(3000);
    expect(h.store.state(SESSION).next_seq).toBe(4); // seq2 given up, seq3 consumed
  });

  it('C: uses the official 1500 ms gap from config', async () => {
    const h = harness();
    await startNight(h, SESSION, 1500);

    const startedAt = Date.now();
    const r3 = await h.engine.process(endEvent(3));
    const elapsed = Date.now() - startedAt;

    expect(r3.status).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(1450); // a real 1500 ms wait
    expect(elapsed).toBeLessThan(7000); // inside the internal deadline
  });

  it('G: a late copy of a given-up seq is 409 STALE_SEQ and is not stored', async () => {
    const h = harness();
    await startNight(h, SESSION, 80);
    await h.engine.process(endEvent(3)); // gives seq2's slot up

    const late = await h.engine.process(endEvent(2));

    expect(late).toEqual({ status: 409, body: { error: 'STALE_SEQ' } });
    expect(await h.store.findEvent(SESSION, 2)).toBeNull(); // not stored
    expect(h.processorCallsFor(2)).toBe(0); // never processed
    expect(h.store.state(SESSION).next_seq).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// D, E, F, H, N: duplicates, fingerprints, mismatches, concurrency
// ---------------------------------------------------------------------------

describe('M4 engine: idempotency and payload identity', () => {
  it('D: an exact duplicate replays the original answer; the processor runs once', async () => {
    const h = harness();
    await startNight(h);

    const first = await h.engine.process(endEvent(2));
    const duplicate = await h.engine.process(endEvent(2));

    expect(first.status).toBe(200);
    expect(duplicate).toEqual(first);
    expect(h.processorCallsFor(2)).toBe(1);
    expect(h.store.events.size).toBe(2); // never stored twice
  });

  it('E: same payload with a different received_at is still a duplicate', async () => {
    const h = harness();
    await startNight(h);

    const first = await h.engine.process(endEvent(2, SESSION, '2026-12-10T23:59:59+06:00'));
    const otherCopy = await h.engine.process(endEvent(2, SESSION, '2026-12-11T00:00:03+06:00'));

    expect(otherCopy).toEqual(first);
    expect(h.processorCallsFor(2)).toBe(1);
  });

  it('F: same seq with a different payload is 409 PAYLOAD_MISMATCH (answered and pending)', async () => {
    const h = harness();
    await startNight(h);

    // (a) the original was already answered
    await h.engine.process(endEvent(2));
    const changed = await h.engine.process({ ...endEvent(2), ts: '2026-12-10T23:00:05+06:00' });
    expect(changed).toEqual({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    expect((await h.store.findEvent(SESSION, 2))?.payload.ts).toBe(wire(2)); // original intact

    // (b) the original is still pending (unanswered)
    await h.store.insertEvent(endEvent(3));
    const pendingChanged = await h.engine.process({ ...endEvent(3), ts: '2026-12-10T23:00:09+06:00' });
    expect(pendingChanged).toEqual({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    expect((await h.store.findEvent(SESSION, 3))?.response).toBeNull();
    expect(h.processorCallsFor(3)).toBe(0);
  });

  it('H: two simultaneous deliveries of the same seq produce one processing and equal answers', async () => {
    const h = harness();
    await startNight(h);

    const [a, b] = await Promise.all([h.engine.process(endEvent(2)), h.engine.process(endEvent(2))]);

    expect(a.status).toBe(200);
    expect(b).toEqual(a);
    expect(h.processorCallsFor(2)).toBe(1);
    expect(h.store.state(SESSION).next_seq).toBe(3);
  });

  it('N: replays the exact HTTP status and response body', async () => {
    const h = harness();
    await startNight(h);

    const original = await h.engine.process(endEvent(2));
    const replayed = await h.engine.process(endEvent(2, SESSION, '2026-12-10T23:58:00+06:00'));

    expect(original.status).toBe(200);
    expect(replayed.status).toBe(original.status);
    expect(replayed.body).toEqual(original.body);
    expect(replayed.body).toEqual(expect.objectContaining({ decision: 'ACK', matched_rules: ['R-2'] }));
  });
});

// ---------------------------------------------------------------------------
// I: session independence
// ---------------------------------------------------------------------------

describe('M4 engine: session isolation', () => {
  it('I: two nights run on independent cursors and never wait for each other', async () => {
    const h = harness();
    await startNight(h, SESSION);
    await startNight(h, OTHER_SESSION);

    const [r1, r2] = await Promise.all([
      h.engine.process(endEvent(2, SESSION)),
      h.engine.process(endEvent(2, OTHER_SESSION)),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(h.store.state(SESSION).next_seq).toBe(3);
    expect(h.store.state(OTHER_SESSION).next_seq).toBe(3);

    // A pending event in night 2 must not hold up night 1.
    await h.store.insertEvent(endEvent(3, OTHER_SESSION));
    const r3 = await h.engine.process(endEvent(3, SESSION));
    expect(r3.status).toBe(200);
    expect(h.store.state(OTHER_SESSION).next_seq).toBe(3); // night 2 untouched
    expect((await h.store.findEvent(OTHER_SESSION, 3))?.response).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// K: lease behaviour
// ---------------------------------------------------------------------------

describe('M4 engine: processing lease', () => {
  it('K: recovers an expired lease, refuses a live foreign lease, resumes after release', async () => {
    const h = harness({ engine: { deadlineMs: 150 } });
    await startNight(h);

    // A crashed worker's expired lease is taken over.
    h.store.presetLease(SESSION, 'dead-worker', new Date(Date.now() - 1000));
    const r2 = await h.engine.process(endEvent(2));
    expect(r2.status).toBe(200);
    expect(h.store.state(SESSION).lease_owner).toBeNull(); // released after the work

    // A live foreign lease is neither stolen nor processed under.
    h.store.presetLease(SESSION, 'other-instance', new Date(Date.now() + 60_000));
    const blocked = await h.engine.process(endEvent(3));
    expect(blocked).toEqual({ status: 500, body: { error: 'INTERNAL_ERROR' } });
    expect(h.processorCallsFor(3)).toBe(0);
    expect(h.store.state(SESSION).lease_owner).toBe('other-instance'); // not stolen

    // Its owner crashes (expiry passes) → the stored pending event resumes.
    h.store.presetLease(SESSION, 'other-instance', new Date(Date.now() - 1));
    const recovered = await h.engine.process(endEvent(3));
    expect(recovered).toEqual({ status: 200, body: answer(3) });
    expect(h.store.state(SESSION).next_seq).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// L: HTTP 400 never consumes a sequence
// ---------------------------------------------------------------------------

describe('M4 engine: HTTP 400 vs HTTP 422', () => {
  it('rejects a preflight failure before storing the event or consuming its seq', async () => {
    let accountExists = false;
    const h = harness({
      engine: {
        preflight: async (event) =>
          event.seq === 2 && !accountExists
            ? { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } }
            : null,
      },
    });
    await startNight(h);

    const rejected = await h.engine.process(endEvent(2));
    expect(rejected).toEqual({ status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });
    expect(await h.store.findEvent(SESSION, 2)).toBeNull();
    expect(h.store.state(SESSION).next_seq).toBe(2);
    expect(h.processorCallsFor(2)).toBe(0);

    accountExists = true;
    expect(await h.engine.process(endEvent(2))).toEqual({
      status: 200,
      body: answer(2),
    });
  });

  it('L: an invalid event is rejected before persistence and consumes no seq', async () => {
    const h = harness();
    await startNight(h);

    const unknownType = await h.engine.process({ ...endEvent(2), type: 'NOT_AN_EVENT' });
    expect(unknownType).toEqual({ status: 400, body: { error: 'UNKNOWN_TYPE' } });

    const missingField = await h.engine.process({
      session_id: SESSION,
      seq: 2,
      type: 'SESSION_END',
      received_at: LATE, // ts missing
    });
    expect(missingField).toEqual({ status: 400, body: { error: 'MISSING_FIELD' } });

    expect(h.store.events.size).toBe(1); // only SESSION_START is stored
    expect(h.store.state(SESSION).next_seq).toBe(2); // cursor untouched
    expect(h.calls.map((event) => event.seq)).toEqual([1]); // processor never called

    // The real seq2 still processes normally afterwards.
    const ok = await h.engine.process(endEvent(2));
    expect(ok).toEqual({ status: 200, body: answer(2) });
  });

  it('M: HTTP 422 consumes its seq, is stored, and duplicates get the same 422', async () => {
    const h = harness({
      processor: async (event): Promise<ProcessorResult> =>
        event.seq === 2
          ? { status: 422, body: { error: 'COMPILATION_FAILED' } }
          : { status: 200, body: answer(event.seq) },
    });
    await startNight(h);

    const r2 = await h.engine.process(endEvent(2));
    expect(r2).toEqual({ status: 422, body: { error: 'COMPILATION_FAILED' } });
    expect(h.store.state(SESSION).next_seq).toBe(3); // took its seq's turn (PS §8.4)

    const duplicate = await h.engine.process(endEvent(2, SESSION, '2026-12-10T23:57:00+06:00'));
    expect(duplicate).toEqual({ status: 422, body: { error: 'COMPILATION_FAILED' } });
    expect(h.processorCallsFor(2)).toBe(1);
    expect((await h.store.findEvent(SESSION, 2))?.response_status).toBe(422);
  });

  it('rejects a processor that answers 400/409, without advancing the cursor', async () => {
    const h = harness({
      processor: async (event): Promise<ProcessorResult> =>
        event.seq === 2
          ? { status: 400, body: { error: 'FORBIDDEN' } }
          : { status: 200, body: answer(event.seq) },
    });
    await startNight(h);

    await expect(h.engine.process(endEvent(2))).rejects.toThrow(/400\/409/);
    expect(h.store.state(SESSION).next_seq).toBe(2); // crash never advances the seq
    expect(h.store.state(SESSION).lease_owner).toBeNull(); // lease released on failure
    expect((await h.store.findEvent(SESSION, 2))?.response).toBeNull(); // retryable
  });
});
