import { describe, expect, it } from 'vitest';
import { evaluateMoneyOutRules } from '../../src/decision/evaluate-money-out.js';
import { validateEvent } from '../../src/validators/validate-event.js';
import type { NightEvent } from '../../src/validators/event.schemas.js';

function transfer(): Extract<NightEvent, { type: 'TRANSFER' }> {
  const result = validateEvent({
    session_id: 'S-1',
    seq: 1,
    type: 'TRANSFER',
    ts: '2026-12-10T23:30:00+06:00',
    received_at: '2026-12-10T23:30:00+06:00',
    customer: {
      id: 'C-1',
      segment: 'SALARIED',
      age_band: '26-35',
      account_age_days: 900,
      last_active_days: 1,
      avg_monthly_out: 20_000,
      home_geo: 'Dhaka',
    },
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
  });
  if (!result.ok || result.event.type !== 'TRANSFER') throw new Error('Invalid transfer fixture');
  return result.event;
}

describe('evaluateMoneyOutRules', () => {
  it('connects the compiler, history feature resolver, and decision engine', () => {
    const result = evaluateMoneyOutRules({
      event: transfer(),
      history: [],
      accountBalance: 5_000,
      ruleset: {
        version: 'R-1',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-1',
            priority: 1,
            enabled: true,
            text: 'If the amount is at least 1 Taka and the account balance is at least 1, decline it as an account takeover, and keep checking the rest.',
          },
        ],
      },
    });

    expect(result.decision).toBe('DECLINE');
    expect(result.reason_codes).toEqual(['ACCOUNT_TAKEOVER']);
    expect(result.matched_rules).toEqual(['R-1']);
    expect(result.facts['event.amount']).toBe(1_000);
    expect(result.facts['account.balance']).toBe(5_000);
  });
});
