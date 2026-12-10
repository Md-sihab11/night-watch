import { describe, expect, it } from 'vitest';
import type { StoredResponse } from '../../src/db/documents.js';
import { resolveFeatures, type HistoryEvent } from '../../src/history/feature-resolver.js';
import { validateEvent } from '../../src/validators/validate-event.js';
import type { NightEvent } from '../../src/validators/event.schemas.js';

const CUSTOMER = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 900,
  last_active_days: 1,
  avg_monthly_out: 20_000,
  home_geo: 'Dhaka',
} as const;

const RESPONSE: StoredResponse = {
  decision: 'ACK',
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
};

function event(type: string, seq: number, ts: string, fields: Record<string, unknown> = {}): NightEvent {
  const parsed = validateEvent({
    session_id: 'S-1',
    seq,
    type,
    ts,
    received_at: ts,
    ...fields,
  });
  if (!parsed.ok) throw new Error(`Invalid fixture for ${type}: ${parsed.code}`);
  return parsed.event;
}

function history(payload: NightEvent, response: StoredResponse | null = RESPONSE): HistoryEvent {
  return {
    seq: payload.seq,
    ts: new Date(payload.ts),
    payload,
    response,
  };
}

const transferFields = {
  customer: CUSTOMER,
  account_id: 'A-1',
  amount: 1_000,
  rail: 'NPSB',
  device_id: 'D-1',
  geo: 'Dhaka',
  counterparty: {
    account_id: 'X-1',
    bank: 'Bank',
    name: 'Payee',
    first_seen: null,
  },
};

describe('resolveFeatures', () => {
  it('resolves money-out facts and inclusive windows without double-counting current events', () => {
    const prior = event('TRANSFER', 1, '2026-12-10T23:20:00+06:00', {
      ...transferFields,
      amount: 3_000,
    });
    const current = event('TRANSFER', 2, '2026-12-10T23:30:00+06:00', transferFields);

    const facts = resolveFeatures(current, [history(prior)], { accountBalance: 8_000 });

    expect(facts['account.balance']).toBe(8_000);
    expect(facts['txn.hour']).toBe(23);
    expect(facts['txn.geo_is_home']).toBe(true);
    expect(facts['txn.amount_pct_of_monthly_avg']).toBe(5);
    expect(facts['counterparty.is_new']).toBe(true);
    expect(facts['f.out_count_10m']).toBe(1); // exactly on the inclusive boundary
    expect(facts['f.out_sum_30m']).toBe(3_000);
    expect(facts['f.out_sum_30m_inc']).toBe(4_000);
  });

  it('resolves latest history, verdict state, missing history, and empty values safely', () => {
    const swap = event('SIM_SWAP', 1, '2026-12-10T22:30:00+06:00', { customer: CUSTOMER });
    const earlierTransfer = event('TRANSFER', 2, '2026-12-10T22:45:00+06:00', transferFields);
    const verdict = event('ANALYST_VERDICT', 3, '2026-12-10T23:00:00+06:00', {
      ref_seq: 2,
      verdict: 'FRAUD',
    });
    const current = event('TRANSFER', 4, '2026-12-10T23:30:00+06:00', {
      ...transferFields,
      counterparty: { ...transferFields.counterparty, first_seen: '2026-12-10' },
    });

    const facts = resolveFeatures(
      current,
      [history(swap), history(earlierTransfer), history(verdict)],
    );

    expect(facts['f.mins_since_sim_swap']).toBe(60);
    expect(facts['counterparty.first_seen_days']).toBe(0);
    expect(facts['counterparty.confirmed_fraud']).toBe(true);
    expect(facts['counterparty.mins_since_beneficiary_add']).toBeNull();
    expect(facts['f.last_memo']).toBeNull();

    const noHistory = resolveFeatures(current, []);
    expect(noHistory['f.out_count_10m']).toBe(0);
    expect(noHistory['f.mins_since_sim_swap']).toBeNull();
    expect(noHistory['account.balance']).toBeNull();
  });

  it('ignores pending, future-sequence, cross-session, and out-of-window history', () => {
    const current = event('TRANSFER', 5, '2026-12-10T23:30:00+06:00', transferFields);
    const pending = history(
      event('TRANSFER', 1, '2026-12-10T23:25:00+06:00', transferFields),
      null,
    );
    const future = history(event('TRANSFER', 6, '2026-12-10T23:29:00+06:00', transferFields));
    const old = history(event('TRANSFER', 2, '2026-12-10T21:00:00+06:00', transferFields));
    const otherSession = {
      ...history(event('TRANSFER', 3, '2026-12-10T23:25:00+06:00', transferFields)),
      payload: {
        ...event('TRANSFER', 3, '2026-12-10T23:25:00+06:00', transferFields),
        session_id: 'S-OTHER',
      },
    };

    const facts = resolveFeatures(current, [pending, future, old, otherSession]);
    expect(facts['f.out_count_10m']).toBe(0);
  });

  it('returns missing for inapplicable features and malformed time inputs', () => {
    const end = event('SESSION_END', 1, '2026-12-10T23:30:00+06:00');
    const facts = resolveFeatures(end, []);
    expect(facts['account.balance']).toBeNull();
    expect(facts['txn.hour']).toBeNull();
    expect(facts['f.out_count_10m']).toBeNull();

    const malformed = {
      ...end,
      ts: 'not-a-timestamp',
    } as NightEvent;
    expect(resolveFeatures(malformed, [])['f.mins_since_sim_swap']).toBeNull();

    const currentTransfer = event('TRANSFER', 2, '2026-12-10T23:30:00+06:00', transferFields);
    expect(
      resolveFeatures(currentTransfer, [], { accountBalance: 1.5 })['account.balance'],
    ).toBeNull();
  });
});
