import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createDecisionProcessor, type DecisionProcessorRepositories } from '../../src/decision/processor.js';
import type { SessionRuleset, StoredResponse } from '../../src/db/documents.js';
import type { HistoryRepository } from '../../src/history/history.repository.js';
import { createOrderingEngine, type EventProcessor, type OrderingEngine } from '../../src/ordering/engine.js';
import { MemoryOrderingStore } from '../helpers/memory-ordering-store.js';
import type { NightEvent, SessionStartEvent } from '../../src/validators/event.schemas.js';

// ---------------------------------------------------------------------------
// RL §1.8 — failed SESSION_START: night exists, no rules, `default` in force.
// Focused regression tests; only src/decision/processor.ts was changed.
// ---------------------------------------------------------------------------

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const APPROVE_NONE = { decision: 'APPROVE', reason: 'NONE' } as const;
const badRules: SessionRuleset = {
  version: 'R-BAD',
  default: { ...APPROVE_NONE },
  rules: [{ id: 'R1', priority: 1, enabled: true, text: 'this is not a rule at all' }],
};
const validRules: SessionRuleset = {
  version: 'R-1',
  default: { ...APPROVE_NONE },
  rules: [
    {
      id: 'R1',
      priority: 1,
      enabled: true,
      text: 'If the amount is at least 500 Taka, decline it as a card testing, keep checking the rest.',
    },
  ],
};
const invalidUpdateRules: SessionRuleset = {
  version: 'R-2',
  default: { decision: 'DECLINE', reason: 'CARD_TESTING' },
  rules: [{ id: 'X', priority: 1, enabled: true, text: 'nonsense' }],
};

function sessionStart(
  session_id: string,
  seq = 1,
  rules: SessionRuleset = { version: 'R-1', default: { ...APPROVE_NONE }, rules: [] },
): SessionStartEvent {
  return {
    session_id,
    seq,
    type: 'SESSION_START',
    ts: '2026-12-10T22:30:00+06:00',
    received_at: '2026-12-10T22:30:00+06:00',
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 80_000 }],
      rules,
    },
  };
}

function transfer(session_id: string, seq: number, amount = 1_000): NightEvent {
  return {
    session_id,
    seq,
    type: 'TRANSFER',
    ts: '2026-12-10T23:00:00+06:00',
    received_at: '2026-12-10T23:00:00+06:00',
    customer: {
      id: 'C-1',
      segment: 'SALARIED',
      age_band: '26-35',
      account_age_days: 1460,
      last_active_days: 1,
      avg_monthly_out: 30_000,
      home_geo: 'Dhaka',
    },
    account_id: 'A-1',
    amount,
    rail: 'NPSB',
    device_id: 'D-1',
    geo: 'Dhaka',
    counterparty: { account_id: 'X-1', bank: 'Eastern Bank', name: 'R', first_seen: null },
  };
}

function rulesUpdate(session_id: string, seq: number, rules: SessionRuleset): NightEvent {
  return {
    session_id,
    seq,
    type: 'RULES_UPDATE',
    ts: '2026-12-10T23:05:00+06:00',
    received_at: '2026-12-10T23:05:00+06:00',
    rules,
  };
}

// ---------------------------------------------------------------------------
// Shared in-memory harness (repo test double + real processor + real engine).
// ---------------------------------------------------------------------------

interface AccountRow {
  session_id: string;
  account_id: string;
  customer_id: string;
  opening_balance: number;
  balance: number;
  frozen: boolean;
}

interface Harness {
  store: MemoryOrderingStore;
  engine: OrderingEngine;
  accounts: AccountRow[];
  holds: Array<{ session_id: string; ref_seq: number; account_id: string; amount: number }>;
  ledger: Array<{ session_id: string; seq: number; account_id: string; kind: string; amount: number; balance_after: number }>;
  processingOrder: number[];
  counts: { bootstrap: number; updateRules: number; recordAnswer: number };
}

function makeHarness(): Harness {
  const store = new MemoryOrderingStore();
  const accounts: AccountRow[] = [];
  const holds: Harness['holds'] = [];
  const ledger: Harness['ledger'] = [];
  const processingOrder: number[] = [];
  const counts = { bootstrap: 0, updateRules: 0, recordAnswer: 0 };

  // MemoryOrderingStore keeps only the session; mirror session-init accounts.
  const originalBootstrap = store.bootstrapSession.bind(store);
  store.bootstrapSession = async (event: SessionStartEvent): Promise<void> => {
    counts.bootstrap += 1;
    const sessionExists = store.sessions.has(event.session_id);
    await originalBootstrap(event);
    if (!sessionExists) {
      for (const acc of event.config.accounts) {
        accounts.push({
          session_id: event.session_id,
          account_id: acc.account_id,
          customer_id: acc.customer_id,
          opening_balance: acc.balance,
          balance: acc.balance,
          frozen: false,
        });
      }
    }
  };

  const repositories: DecisionProcessorRepositories = {
    sessions: {
      findBySessionId: async (id) => store.sessions.get(id) ?? null,
      updateRules: async (id, rules) => {
        counts.updateRules += 1;
        const s = store.sessions.get(id);
        if (s === undefined) return false;
        s.rules = clone(rules);
        return true;
      },
      markEnded: async (id, at) => {
        const s = store.sessions.get(id);
        if (s === undefined) return false;
        s.ended_at = at;
        return true;
      },
    },
    accounts: {
      exists: async (sid, aid) => accounts.some((a) => a.session_id === sid && a.account_id === aid),
      findByAccountId: async (sid, aid) => accounts.find((a) => a.session_id === sid && a.account_id === aid) ?? null,
      adjustBalance: async (sid, aid, delta) => {
        const a = accounts.find((x) => x.session_id === sid && x.account_id === aid);
        if (a === undefined) return null;
        a.balance += delta;
        return { ...a };
      },
      conditionalUpdate: async (sid, aid, condition, update) => {
        const a = accounts.find((x) => x.session_id === sid && x.account_id === aid);
        if (a === undefined) return null;
        const guard = condition['balance'] as { $gte?: number } | undefined;
        if (guard?.$gte !== undefined && a.balance < guard.$gte) return null;
        if (condition['frozen'] === false && a.frozen) return null;
        if (update.$inc?.balance !== undefined) a.balance += update.$inc.balance;
        return { ...a };
      },
      setFrozen: async (sid, aid) => {
        const a = accounts.find((x) => x.session_id === sid && x.account_id === aid);
        if (a === undefined || a.frozen) return false;
        a.frozen = true;
        return true;
      },
    },
    events: {
      findBySeq: (sid, seq) => store.findEvent(sid, seq),
      recordAnswer: async (sid, seq, status, body) => {
        counts.recordAnswer += 1;
        await store.recordAnswer(sid, seq, status, body); // Memory store returns boolean; we return doc/null like Mongo
        return store.findEvent(sid, seq);
      },
    },
    holds: {
      insert: async (input) => { holds.push(clone(input)); },
      findOpen: async () => null,
      compareAndResolve: async () => null,
    },
    counterparties: { markConfirmedFraud: async () => true },
    holdUsage: { tryConsumeCapacity: async () => true },
    ledgerEntries: { insert: async (entry) => { ledger.push(clone(entry)); } },
  };

  const history = {
    findProcessedBefore: async (sid: string, seq: number) =>
      [...store.events.values()]
        .filter((e) => e.session_id === sid && e.seq < seq && e.response !== null)
        .sort((a, b) => a.seq - b.seq),
  } satisfies Pick<HistoryRepository, 'findProcessedBefore'>;

  const transaction = async <T>(work: (options: Record<string, never>) => Promise<T>): Promise<T> => work({});
  const processor = createDecisionProcessor({ repositories, history, transaction });
  const spyingProcessor: EventProcessor = async (event, context) => {
    processingOrder.push(event.seq);
    return processor(event, context);
  };
  const engine = createOrderingEngine({ store, processor: spyingProcessor });

  return { store, engine, accounts, holds, ledger, processingOrder, counts };
}

const FAILED_422 = { status: 422, body: { error: 'COMPILATION_FAILED' } };

// ---------------------------------------------------------------------------
// A. Failed SESSION_START
// ---------------------------------------------------------------------------

describe('RL §1.8 A — failed SESSION_START', () => {
  it('returns 422, consumes seq, creates session + accounts, keeps no rules', async () => {
    const h = makeHarness();
    const event = sessionStart('S-FAIL-START', 1, clone(badRules));
    const result = await h.engine.process(clone(event));

    expect(result).toEqual(FAILED_422); // invalid rules → 422
    expect((await h.store.ensureState('S-FAIL-START')).next_seq).toBe(2); // seq consumed
    expect(h.counts.bootstrap).toBe(1); // session creation attempted once
    expect(h.store.sessions.has('S-FAIL-START')).toBe(true); // night exists
    expect((await h.store.findEvent('S-FAIL-START', 1))?.response_status).toBe(422);
    expect((await h.store.findEvent('S-FAIL-START', 1))?.response).toEqual({ error: 'COMPILATION_FAILED' });

    const session = h.store.sessions.get('S-FAIL-START');
    expect(session?.rules).toEqual({
      version: badRules.version, // retained version
      default: badRules.default, // retained `default`
      rules: [], // invalid rules never activated
    });
    expect(session?.config.hold_capacity_per_hour).toBe(5); // session config retained
    expect(session?.config.gap_timeout_ms).toBe(1500);
    expect(session?.ended_at).toBeNull();
    expect(h.accounts).toEqual([
      // accounts created per spec, unchanged, frozen=false
      { session_id: 'S-FAIL-START', account_id: 'A-1', customer_id: 'C-1', opening_balance: 80_000, balance: 80_000, frozen: false },
    ]);
    expect(h.ledger).toHaveLength(0); // no side effects
    expect(h.holds).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// B. Default fallback
// ---------------------------------------------------------------------------

describe('RL §1.8 B — default fallback', () => {
  it('valid TRANSFER uses ruleset `default`, correct facts/balance/ledger/actions', async () => {
    const h = makeHarness();
    const failedRules = clone(badRules); // invalid rule texts; `default` = APPROVE/NONE
    await h.engine.process(sessionStart('S-FAIL-START', 1, failedRules));
    const result = await h.engine.process(transfer('S-FAIL-START', 2, 1_000));

    expect(result.status).toBe(200); // valid event not poisoned
    const body = result.body as StoredResponse;
    expect(body.decision).toBe(failedRules.default.decision); // `default.decision`
    expect(body.reason_codes).toEqual([failedRules.default.reason]); // `default.reason`
    expect(body.reason_codes).toEqual(['NONE']);
    expect(body.matched_rules).toEqual([]); // no rules in force
    expect(body.actions).toEqual([]); // no FREEZE
    expect(body.balance_after).toBe(79_000); // 80000 - 1000
    expect(body.facts).toEqual({}); // no enabled rules read facts
    expect(typeof body.explanation).toBe('string');
    expect(h.accounts.find((a) => a.account_id === 'A-1')?.balance).toBe(79_000); // account consistent
    expect(h.ledger).toEqual([
      // financial effects: one DEBIT matching the approved transfer
      expect.objectContaining({ session_id: 'S-FAIL-START', seq: 2, account_id: 'A-1', kind: 'DEBIT', amount: 1_000, balance_after: 79_000 }),
    ]);
    expect(h.holds).toHaveLength(0); // not HOLD
  });
});

// ---------------------------------------------------------------------------
// C. Duplicate failed SESSION_START
// ---------------------------------------------------------------------------

describe('RL §1.8 C — duplicate failed SESSION_START', () => {
  it('replays original 422; no duplicate initialization or side effects', async () => {
    const h = makeHarness();
    const event = sessionStart('S-FAIL-DUP', 1, clone(badRules));
    const first = await h.engine.process(clone(event));
    const snapshotAccounts = h.accounts.length;
    const snapshotUpdateRules = h.counts.updateRules;
    const snapshotBootstrap = h.counts.bootstrap;
    const snapshotSessionRules = clone(h.store.sessions.get('S-FAIL-DUP')?.rules);

    const duplicate = await h.engine.process(clone(event)); // identical event
    expect(first).toEqual(FAILED_422);
    expect(duplicate).toEqual(first); // original 422 replayed
    expect(duplicate.status).toBe(422);
    expect(duplicate.body).toEqual({ error: 'COMPILATION_FAILED' });
    expect(h.counts.bootstrap).toBe(snapshotBootstrap); // no re-initialization
    expect(h.accounts).toHaveLength(snapshotAccounts); // no duplicate accounts
    expect(h.counts.updateRules).toBe(snapshotUpdateRules); // sanitization not repeated
    expect(h.store.sessions.get('S-FAIL-DUP')?.rules).toEqual(snapshotSessionRules);
    expect((await h.store.ensureState('S-FAIL-DUP')).next_seq).toBe(2); // not advanced twice
    const perSeq = [...h.store.events.values()].filter((e) => e.session_id === 'S-FAIL-DUP' && e.seq === 1);
    expect(perSeq).toHaveLength(1); // no duplicate records
    expect(h.ledger).toHaveLength(0);
    expect(h.holds).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// D. Valid RULES_UPDATE recovery
// ---------------------------------------------------------------------------

describe('RL §1.8 D — valid RULES_UPDATE recovery', () => {
  it('installs valid rules; subsequent events use updated rules', async () => {
    const h = makeHarness();
    await h.engine.process(sessionStart('S-RECOVER', 1, clone(badRules)));
    const update = await h.engine.process(rulesUpdate('S-RECOVER', 2, clone(validRules)));
    expect(update.status).toBe(200);
    expect(h.store.sessions.get('S-RECOVER')?.rules).toEqual(validRules); // replaced wholesale
    expect(h.store.sessions.get('S-RECOVER')?.rules.version).toBe('R-1');
    expect(h.store.sessions.get('S-RECOVER')?.rules.rules.length).toBe(1);

    const result = await h.engine.process(transfer('S-RECOVER', 3, 1_000)); // amount 1000 >= 500
    const body = result.body as StoredResponse;
    expect(result.status).toBe(200);
    expect(body.decision).toBe('DECLINE'); // updated rules evaluated, not `default`
    expect(body.reason_codes).toEqual(['CARD_TESTING']);
    expect(body.matched_rules).toEqual(['R1']);
    expect(body.actions).toEqual([]);
    expect(h.accounts.find((a) => a.account_id === 'A-1')?.balance).toBe(80_000); // DECLINE: no money movement
    expect(h.ledger).toHaveLength(0);
    expect(h.holds).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// E. Failed RULES_UPDATE preserves previous valid ruleset
// ---------------------------------------------------------------------------

describe('RL §1.8 E — failed RULES_UPDATE', () => {
  it('previously valid ruleset remains active', async () => {
    const h = makeHarness();
    await h.engine.process(sessionStart('S-KEEP', 1, clone(validRules)));
    const before = clone(h.store.sessions.get('S-KEEP')?.rules);

    const failed = await h.engine.process(rulesUpdate('S-KEEP', 2, clone(invalidUpdateRules)));
    expect(failed).toEqual(FAILED_422); // 422 for the failed update itself
    expect((await h.store.ensureState('S-KEEP')).next_seq).toBe(3); // consumed
    expect((await h.store.findEvent('S-KEEP', 2))?.response_status).toBe(422);
    expect(h.store.sessions.get('S-KEEP')?.rules).toEqual(before); // previous ruleset in force
    expect(h.store.sessions.get('S-KEEP')?.rules.version).toBe('R-1');
    expect(h.store.sessions.get('S-KEEP')?.rules.rules[0]?.id).toBe('R1');

    const result = await h.engine.process(transfer('S-KEEP', 3, 1_000)); // amount 1000 >= 500
    const body = result.body as StoredResponse;
    expect(result.status).toBe(200);
    expect(body.decision).toBe('DECLINE'); // previous R-1 matching rule
    expect(body.reason_codes).toEqual(['CARD_TESTING']);
    expect(body.matched_rules).toEqual(['R1']);
    expect(h.store.sessions.get('S-KEEP')?.rules.version).toBe('R-1'); // not `invalidUpdateRules.version`
  });
});

// ---------------------------------------------------------------------------
// F. P-03 regression replay (original fixture, unmodified)
// ---------------------------------------------------------------------------

interface FixtureDelivery { event: NightEvent; status: number; body: StoredResponse }
const p03 = JSON.parse(
  readFileSync(new URL('../../docs/specs/Night_Watch_Night_0.json', import.meta.url), 'utf8'),
) as { night: string; deliveries: FixtureDelivery[] };
const bySeq = new Map(p03.deliveries.map((d) => [(d.event as unknown as { seq: number }).seq, d]));
const p03Event = (seq: number): NightEvent => clone(bySeq.get(seq)!.event);

describe('F — original P-03 replay (read-only fixture)', () => {
  it('reproduces P-03 in delivery order 1,2,4,3,5,6,7 with required checks', async () => {
    expect(p03.night).toBe('P-03');
    const sessionId = (p03Event(1) as unknown as { session_id: string }).session_id;
    const h = makeHarness();

    const results = new Map<number, { status: number; body: StoredResponse }>();
    results.set(1, await h.engine.process(p03Event(1))); // seq1 SESSION_START
    results.set(2, await h.engine.process(p03Event(2))); // seq2 LOGIN

    const p4 = h.engine.process(p03Event(4)); // seq4 sent first
    await tick(50); // let seq4 persist pending; seq3 not yet arrived
    const seq4StoredBeforeSeq3 = (await h.store.findEvent(sessionId, 4)) !== null;
    const seq4ResponseBeforeSeq3 = (await h.store.findEvent(sessionId, 4))?.response ?? null; // snapshot value
    const nextSeqBeforeSeq3 = (await h.store.ensureState(sessionId)).next_seq;
    const p3 = h.engine.process(p03Event(3)); // seq3 sent afterwards
    results.set(4, await p4); // seq4
    results.set(3, await p3); // seq3
    results.set(5, await h.engine.process(p03Event(5))); // seq5 RULES_UPDATE
    results.set(6, await h.engine.process(p03Event(6))); // seq6 TRANSFER

    // which earlier failed logins were in history for seq6
    const processedBefore6 = [...h.store.events.values()]
      .filter((e) => e.session_id === sessionId && e.seq < 6 && e.response !== null)
      .sort((a, b) => a.seq - b.seq);
    const customerId = (p03Event(6) as unknown as { customer: { id: string } }).customer.id;
    const failedLogins = processedBefore6.filter(
      (e) => e.payload.type === 'LOGIN' && e.payload.success === false && e.payload.customer.id === customerId,
    );

    const account = h.accounts.find((a) => a.account_id === 'A-113')!;
    const accountBeforeDuplicate = account.balance; // snapshot at seq6 (duplicate tested after)
    const ledgerCountBeforeDuplicate = h.ledger.length;
    const holdsCountBeforeDuplicate = h.holds.length;
    const openingBalance = account.opening_balance;

    const seq6 = results.get(6)!;
    const duplicate = await h.engine.process(p03Event(6)); // duplicate replay
    const accountAfterDuplicate = h.accounts.find((a) => a.account_id === 'A-113')!.balance;
    const ledgerCountAfterDuplicate = h.ledger.length;
    const holdsCountAfterDuplicate = h.holds.length;

    results.set(7, await h.engine.process(p03Event(7))); // seq7 SESSION_END

    // --- ordering checks
    expect(seq4StoredBeforeSeq3).toBe(true); // seq4 buffered/stored pending
    expect(seq4ResponseBeforeSeq3).toBeNull(); // not answered before seq3
    expect(nextSeqBeforeSeq3).toBe(3); // cursor waits at hole
    const firstSevenProcessing = h.processingOrder.slice(0, 7);
    expect(firstSevenProcessing).toEqual([1, 2, 3, 4, 5, 6, 7]); // strict in-order processing
    expect(h.processingOrder.filter((seq) => seq === 4)).toHaveLength(1); // no re-processing
    const perSeq = new Map<number, number>();
    for (const e of h.store.events.values()) {
      if (e.session_id !== sessionId) continue;
      perSeq.set(e.seq, (perSeq.get(e.seq) ?? 0) + 1);
    }
    expect([...perSeq.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect([...perSeq.values()].every((n) => n === 1)).toBe(true); // no duplicate records
    expect((await h.store.ensureState(sessionId)).next_seq).toBe(8);

    // --- per-seq results vs fixture
    for (const seq of [1, 2, 3, 4, 5, 7]) {
      const exp = bySeq.get(seq)!;
      const got = results.get(seq)!;
      expect(got.status, `seq${seq} status`).toBe(exp.status);
      expect(got.body, `seq${seq} body`).toEqual(exp.body);
    }

    // --- both failed logins counted
    expect(failedLogins.map((e) => e.seq)).toEqual([2, 3]);
    // event-time vs received_at
    const seq3ev = p03Event(3) as unknown as { ts: string; received_at: string };
    const seq4ev = p03Event(4) as unknown as { ts: string; received_at: string };
    expect(new Date(seq3ev.ts).getTime()).toBeLessThan(new Date(seq4ev.ts).getTime()); // event ts order
    expect(new Date(seq3ev.received_at).getTime()).toBeGreaterThan(new Date(seq4ev.received_at).getTime()); // received_at inverted

    // --- seq6 checks
    expect(seq6.status).toBe(200);
    const body = seq6.body as StoredResponse;
    expect(body.decision).toBe('HOLD');
    expect(body.reason_codes).toEqual(['ACCOUNT_TAKEOVER']);
    expect(body.matched_rules).toEqual(['R-ATO-03']); // R-ATO-03 matches
    expect(body.matched_rules).not.toContain('R-ATO-02'); // R-ATO-02 does NOT match
    expect(body.actions).toEqual([]);
    expect(body.balance_after).toBe(65_000); // 80000 - 15000
    expect(body.facts).toMatchObject({
      'f.mins_since_sim_swap': 15,
      'counterparty.is_new': true,
      'f.out_count_10m': 0,
      'f.failed_logins_45m': 2,
    });
    const facts = body.facts ?? {};
    const simWithin60 = typeof facts['f.mins_since_sim_swap'] === 'number' && facts['f.mins_since_sim_swap'] <= 60;
    const payeeNew = facts['counterparty.is_new'] === true;
    const amountOrOut =
      (typeof facts['event.amount'] === 'number' && facts['event.amount'] >= 50_000) ||
      (typeof facts['f.out_count_10m'] === 'number' && facts['f.out_count_10m'] >= 1);
    expect(simWithin60 && payeeNew && amountOrOut).toBe(false); // R-ATO-02 clauses not all satisfied
    expect(simWithin60).toBe(true);
    expect(facts['f.failed_logins_45m'] as number >= 2).toBe(true); // R-ATO-03 clauses satisfied

    // --- financial + ledger + holds
    expect(openingBalance).toBe(80_000);
    expect(openingBalance - 15_000).toBe(body.balance_after);
    expect(accountBeforeDuplicate).toBe(65_000); // account snapshot at seq6
    expect(h.accounts.find((a) => a.account_id === 'A-113')?.balance).toBe(65_000); // final
    expect(h.ledger).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ seq: 6, account_id: 'A-113', kind: 'DEBIT', amount: 15_000, balance_after: 65_000 }),
      ]),
    );
    expect(h.ledger.filter((l) => l.seq === 6)).toHaveLength(1); // one movement at seq6
    expect(ledgerCountBeforeDuplicate).toBe(1);
    expect(holdsCountBeforeDuplicate).toBe(1);
    expect(h.holds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ session_id: sessionId, ref_seq: 6, account_id: 'A-113', amount: 15_000 }),
      ]),
    );
    expect(h.holds).toHaveLength(1);
    expect(duplicate).toEqual(seq6); // exact original replay
    expect(accountAfterDuplicate).toBe(accountBeforeDuplicate); // duplicate adds nothing
    expect(ledgerCountAfterDuplicate).toBe(ledgerCountBeforeDuplicate);
    expect(holdsCountAfterDuplicate).toBe(holdsCountBeforeDuplicate);
    expect(ledgerCountAfterDuplicate + /* seq7 */ 0).toBe(1);
    expect(h.ledger.length).toBe(1); // seq7 + duplicate add nothing
    expect(accountBeforeDuplicate).toBe(65_000);
  });
});
