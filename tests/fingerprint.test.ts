import { describe, expect, it } from 'vitest';
import { canonicalJson, fingerprintEvent } from '../src/ordering/fingerprint.js';
import type { NightEvent } from '../src/validators/event.schemas.js';

/**
 * M4 §2 — duplicate identity: SHA-256 over canonical JSON of the validated
 * event with `received_at` excluded (organizer clarification).
 */

const BASE: Extract<NightEvent, { type: 'TRANSFER' }> = {
  session_id: 'S-M4-01',
  seq: 7,
  type: 'TRANSFER',
  ts: '2026-12-10T23:07:00+06:00',
  received_at: '2026-12-10T23:07:03+06:00',
  customer: {
    id: 'C-113',
    segment: 'GENERAL',
    age_band: '36-45',
    account_age_days: 900,
    last_active_days: 2,
    avg_monthly_out: 50000,
    home_geo: 'Dhaka',
  },
  account_id: 'A-113',
  amount: 1500,
  rail: 'NPSB',
  device_id: 'D-9',
  geo: 'Dhaka',
  counterparty: { account_id: 'X-771', bank: 'Byte City Bank', name: 'Rahim', first_seen: null },
  memo: null,
};

describe('canonicalJson', () => {
  it('sorts object keys recursively, so property order never matters', () => {
    const a = { b: 1, a: { d: 4, c: 3 }, e: [{ y: 2, x: 1 }] };
    const b = { e: [{ x: 1, y: 2 }], a: { c: 3, d: 4 }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"c":3,"d":4},"b":1,"e":[{"x":1,"y":2}]}');
  });

  it('preserves array order (arrays are part of the payload)', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});

describe('fingerprintEvent', () => {
  it('is a 64-char lowercase SHA-256 hex digest', () => {
    expect(fingerprintEvent(BASE)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores received_at (the only field two copies may differ in)', () => {
    const copy = { ...BASE, received_at: '2026-12-10T23:09:59+06:00' };
    expect(fingerprintEvent(copy)).toBe(fingerprintEvent(BASE));
  });

  it('ignores JSON property order of the delivered object', () => {
    const reordered = {
      memo: null,
      counterparty: { name: 'Rahim', first_seen: null, account_id: 'X-771', bank: 'Byte City Bank' },
      geo: 'Dhaka',
      device_id: 'D-9',
      rail: 'NPSB',
      amount: 1500,
      account_id: 'A-113',
      customer: { home_geo: 'Dhaka', avg_monthly_out: 50000, last_active_days: 2, account_age_days: 900, age_band: '36-45', segment: 'GENERAL', id: 'C-113' },
      received_at: BASE.received_at,
      ts: BASE.ts,
      type: 'TRANSFER',
      seq: 7,
      session_id: 'S-M4-01',
    } satisfies Extract<NightEvent, { type: 'TRANSFER' }>;
    expect(fingerprintEvent(reordered)).toBe(fingerprintEvent(BASE));
  });

  it('changes when any recognized field other than received_at changes', () => {
    const fingerprint = fingerprintEvent(BASE);
    expect(fingerprintEvent({ ...BASE, amount: 1501 })).not.toBe(fingerprint);
    expect(fingerprintEvent({ ...BASE, ts: '2026-12-10T23:08:00+06:00' })).not.toBe(fingerprint);
    expect(fingerprintEvent({ ...BASE, seq: 8 })).not.toBe(fingerprint);
    expect(fingerprintEvent({ ...BASE, counterparty: { ...BASE.counterparty, account_id: 'X-999' } })).not.toBe(
      fingerprint,
    );
  });

  it('fingerprints the M2-normalized event (unknown properties stripped)', async () => {
    const { validateEvent } = await import('../src/validators/validate-event.js');
    // The engine only ever fingerprints M2's output, so an unrecognized
    // property on the wire cannot change a duplicate's identity (§7.2).
    const raw = { ...BASE, some_unrecognized: 'ignored-by-m2' };
    const result = validateEvent(raw);
    expect(result.ok).toBe(true);
    if (result.ok) expect(fingerprintEvent(result.event)).toBe(fingerprintEvent(BASE));
  });
});
