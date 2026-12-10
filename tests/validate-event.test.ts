import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EVENT_TYPES,
  eventSchema,
  eventSchemas,
  type NightEvent,
} from '../src/validators/event.schemas.js';
import {
  classify,
  getEventSchema,
  isEventType,
  validateEvent,
  validationErrorBody,
} from '../src/validators/validate-event.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ENVELOPE = {
  session_id: 'S-014',
  seq: 1,
  ts: '2026-12-10T22:30:00+06:00',
  received_at: '2026-12-10T22:30:00+06:00',
} as const;

const CUSTOMER = {
  id: 'C-113',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 1460,
  last_active_days: 1,
  avg_monthly_out: 30000,
  home_geo: 'Rajshahi',
} as const;

const COUNTERPARTY = {
  account_id: 'X-771',
  bank: 'Eastern Bank',
  name: 'Rakib Traders',
  first_seen: null,
} as const;

const RULESET = {
  version: 'R-1',
  default: { decision: 'APPROVE', reason: 'NONE' },
  rules: [
    {
      id: 'R-ATO-02',
      priority: 10,
      enabled: true,
      text: 'If the customer\'s SIM was swapped 60 minutes ago or less, decline it.',
    },
  ],
} as const;

/** One minimal, spec-valid payload per official event type (§7.3). */
const VALID_BY_TYPE: Record<string, Record<string, unknown>> = {
  ANALYST_VERDICT: { ref_seq: 6, verdict: 'FRAUD' },
  BENEFICIARY_ADD: { customer: CUSTOMER, beneficiary: { account_id: 'X-901', bank: 'BRAC Bank', name: 'Rahim Uddin' } },
  BILL_PAY: { customer: CUSTOMER, account_id: 'A-113', amount: 1200, biller_category: 'ELECTRICITY' },
  CARD_TXN: {
    customer: CUSTOMER,
    account_id: 'A-113',
    amount: 2500,
    card_id: 'CD-77',
    merchant: { id: 'M-12', category: 'GROCERY', country: 'BD' },
    entry_mode: 'POS',
  },
  DEVICE_CHANGE: { customer: CUSTOMER, old_device_id: 'D-old', new_device_id: 'D-new' },
  LOGIN: { customer: CUSTOMER, device_id: 'D-ff02', geo: 'Dhaka', success: false },
  MFS_CASHOUT: { customer: CUSTOMER, account_id: 'A-113', amount: 500, agent_id: 'AG-9', geo: 'Dhaka' },
  PASSWORD_RESET: { customer: CUSTOMER, device_id: 'D-ff02', method: 'SMS_OTP' },
  REMITTANCE_IN: { customer: CUSTOMER, account_id: 'A-113', amount: 20000, source_country: 'SA' },
  RULES_UPDATE: { rules: RULESET },
  SALARY_CREDIT: { customer: CUSTOMER, account_id: 'A-113', amount: 45000, source: 'ACME LTD' },
  SESSION_END: {},
  SESSION_START: {
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-113', customer_id: 'C-113', balance: 80000 }],
      rules: RULESET,
    },
  },
  SIM_SWAP: { customer: CUSTOMER },
  TRANSFER: {
    customer: CUSTOMER,
    account_id: 'A-113',
    amount: 15000,
    rail: 'NPSB',
    device_id: 'D-ff02',
    geo: 'Dhaka',
    counterparty: COUNTERPARTY,
  },
};

function event(type: string, specific: Record<string, unknown> = VALID_BY_TYPE[type] ?? {}): Record<string, unknown> {
  return { ...ENVELOPE, type, ...specific };
}

/** Merges overrides deeply enough for the nested-block tests. */
function withField(payload: Record<string, unknown>, path: string[], value: unknown): Record<string, unknown> {
  const clone: Record<string, unknown> = structuredClone(payload);
  let cursor: Record<string, unknown> = clone;
  for (const key of path.slice(0, -1)) {
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[path[path.length - 1]] = value;
  return clone;
}

function withoutField(payload: Record<string, unknown>, path: string[]): Record<string, unknown> {
  const clone: Record<string, unknown> = structuredClone(payload);
  let cursor: Record<string, unknown> = clone;
  for (const key of path.slice(0, -1)) {
    cursor = cursor[key] as Record<string, unknown>;
  }
  delete cursor[path[path.length - 1]];
  return clone;
}

// ---------------------------------------------------------------------------
// Registry integrity
// ---------------------------------------------------------------------------

describe('event registry (Problem Statement §7.3)', () => {
  it('lists exactly the 15 official event types', () => {
    expect(EVENT_TYPES).toHaveLength(15);
    expect([...EVENT_TYPES]).toEqual([...EVENT_TYPES].sort());
    expect(EVENT_TYPES).toEqual([
      'ANALYST_VERDICT',
      'BENEFICIARY_ADD',
      'BILL_PAY',
      'CARD_TXN',
      'DEVICE_CHANGE',
      'LOGIN',
      'MFS_CASHOUT',
      'PASSWORD_RESET',
      'REMITTANCE_IN',
      'RULES_UPDATE',
      'SALARY_CREDIT',
      'SESSION_END',
      'SESSION_START',
      'SIM_SWAP',
      'TRANSFER',
    ]);
  });

  it('has exactly one schema per official type, no gaps, no extras', () => {
    expect(Object.keys(eventSchemas).sort()).toEqual([...EVENT_TYPES].sort());
    for (const type of EVENT_TYPES) {
      expect(getEventSchema(type)).toBe(eventSchemas[type]);
    }
  });

  it('rejects identification of non-official types', () => {
    expect(isEventType('TRANSFER')).toBe(true);
    expect(isEventType('TRANSFER ')).toBe(false);
    expect(isEventType('transfer')).toBe(false);
    expect(isEventType('')).toBe(false);
    expect(isEventType(42)).toBe(false);
    expect(isEventType(undefined)).toBe(false);
    expect(getEventSchema('NOT_AN_EVENT')).toBeUndefined();
    expect(getEventSchema('toString')).toBeUndefined(); // prototype-pollution style keys
  });

  it('exposes a discriminated union that accepts every official type', () => {
    for (const type of EVENT_TYPES) {
      const result = eventSchema.safeParse(event(type));
      expect(result.success, `${type} should parse via eventSchema`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Envelope (§7.2)
// ---------------------------------------------------------------------------

describe('common envelope (§7.2)', () => {
  it.each([
    ['session_id', 123],
    ['seq', 1.5],
    ['seq', 0],
    ['seq', -3],
    ['seq', '7'],
    ['ts', '2026-12-10 22:30:00+06:00'],
    ['ts', '2026-12-10T22:30:00+05:00'],
    ['ts', '2026-12-10T22:30:00.123+06:00'],
    ['ts', '2026-12-10T22:30:00Z'],
    ['ts', '2026-13-10T22:30:00+06:00'],
    ['ts', '2026-02-30T22:30:00+06:00'],
    ['ts', '2026-12-10T25:30:00+06:00'],
    ['received_at', 'yesterday'],
  ])('rejects invalid %s', (field, value) => {
    const result = validateEvent(withField(event('SESSION_END'), [field], value));
    expect(result).toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it.each(['session_id', 'seq', 'ts', 'received_at', 'type'])('reports MISSING_FIELD for absent %s', (field) => {
    const result = validateEvent(withoutField(event('SESSION_END'), [field]));
    expect(result).toEqual({ ok: false, code: 'MISSING_FIELD' });
  });

  it('accepts whole-second +06:00 timestamps including midnight and leap-day boundaries', () => {
    const stamps = [
      '2026-12-10T22:30:00+06:00',
      '2026-12-11T00:00:00+06:00',
      '2028-02-29T23:59:59+06:00',
      '2027-12-31T23:59:59+06:00',
    ];
    for (const ts of stamps) {
      expect(validateEvent({ ...event('SESSION_END'), ts, received_at: ts }).ok, ts).toBe(true);
    }
  });

  it('does not compare ts with received_at or seq (ordering is a later milestone)', () => {
    // received_at may legitimately precede ts in out-of-order waves (Night_0 seq 4),
    // and ts/seq ordering belongs to the future ordering engine — not M2 validation.
    const payload = { ...event('SESSION_END'), ts: '2026-12-10T23:05:00+06:00', received_at: '2026-12-10T23:05:04+06:00', seq: 4 };
    expect(validateEvent(payload).ok).toBe(true);
    const reversed = { ...event('SESSION_END'), received_at: '2026-12-10T22:00:00+06:00' };
    expect(validateEvent(reversed).ok).toBe(true);
  });

  it('ignores unknown top-level properties but keeps declared ones (§7.2)', () => {
    const result = validateEvent({ ...event('SESSION_END'), totally_unknown: { nested: true }, another: 1 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.event).toEqual({ ...ENVELOPE, type: 'SESSION_END' });
      expect(result.event).not.toHaveProperty('totally_unknown');
      expect(result.event).not.toHaveProperty('another');
    }
  });
});

// ---------------------------------------------------------------------------
// Per-event schemas (§7.3)
// ---------------------------------------------------------------------------

describe('per-event schemas (§7.3)', () => {
  it('accepts one minimal valid payload per official event type', () => {
    for (const type of EVENT_TYPES) {
      const result = validateEvent(event(type));
      expect(result.ok, `${type}: ${result.ok ? '' : result.code}`).toBe(true);
      if (result.ok) expect(result.event.type).toBe(type);
    }
  });

  it('pins the type literal in every event schema', () => {
    for (const type of EVENT_TYPES) {
      const wrong = { ...event(type), type: 'SESSION_END' };
      // Each schema accepts only its own literal...
      const viaSchema = eventSchemas[type].safeParse(wrong);
      if (type === 'SESSION_END') expect(viaSchema.success).toBe(true);
      else expect(viaSchema.success, `${type} must not accept another type literal`).toBe(false);
      // ...and the union matches on the discriminant actually present on the
      // wire: a payload claiming SESSION_END is validated as SESSION_END with
      // all other fields ignored (§7.2), never as a half-validated hybrid.
      const dispatched = validateEvent(wrong);
      expect(dispatched.ok, `${type} dispatch`).toBe(true);
      if (dispatched.ok) expect(dispatched.event.type).toBe('SESSION_END');
    }
  });

  // Field-level failures: one representative required field per event type.
  const REQUIRED_SAMPLE: Record<string, [string[], unknown]> = {
    ANALYST_VERDICT: [['ref_seq'], 'not-a-seq'],
    BENEFICIARY_ADD: [['beneficiary', 'account_id'], 7],
    BILL_PAY: [['amount'], -5],
    CARD_TXN: [['entry_mode'], 'MAGSTRIPE'],
    DEVICE_CHANGE: [['new_device_id'], null],
    LOGIN: [['success'], 'yes'],
    MFS_CASHOUT: [['agent_id'], null],
    PASSWORD_RESET: [['method'], 9],
    REMITTANCE_IN: [['source_country'], null],
    RULES_UPDATE: [['rules', 'default', 'decision'], 'MAYBE'],
    SALARY_CREDIT: [['amount'], 0],
    SESSION_START: [['config', 'gap_timeout_ms'], 1.5],
    SESSION_END: [['seq'], '1'],
    SIM_SWAP: [['customer', 'segment'], 'RETIRED'],
    TRANSFER: [['rail'], 'SWIFT'],
  };

  it.each(Object.entries(REQUIRED_SAMPLE))('%s fails with MISSING_FIELD/INVALID_FIELD as appropriate', (type, [path, bad]) => {
    const payload = event(type);
    // Absent required field -> MISSING_FIELD
    const absent = validateEvent(withoutField(payload, path));
    expect(absent).toEqual({ ok: false, code: 'MISSING_FIELD' });
    // Present but wrong -> INVALID_FIELD
    if (bad !== undefined) {
      const wrong = validateEvent(withField(payload, path, bad));
      expect(wrong).toEqual({ ok: false, code: 'INVALID_FIELD' });
    }
  });

  it('rejects non-object required blocks as INVALID_FIELD (present but wrong)', () => {
    expect(validateEvent(withField(event('TRANSFER'), ['customer'], null))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('TRANSFER'), ['customer'], 'C-113'))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('SESSION_START'), ['config'], []))).toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it('requires the counterparty.first_seen key but allows a null value (§7.6)', () => {
    const absent = validateEvent(withoutField(event('TRANSFER'), ['counterparty', 'first_seen']));
    expect(absent).toEqual({ ok: false, code: 'MISSING_FIELD' });

    const nulled = validateEvent(withField(event('TRANSFER'), ['counterparty', 'first_seen'], null));
    expect(nulled.ok).toBe(true);

    const dated = validateEvent(withField(event('TRANSFER'), ['counterparty', 'first_seen'], '2026-01-05'));
    expect(dated.ok).toBe(true);

    const bogus = validateEvent(withField(event('TRANSFER'), ['counterparty', 'first_seen'], '05/01/2026'));
    expect(bogus).toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it('allows memo to be absent, null, or a string — never a number (§7.3, §7.4)', () => {
    expect(validateEvent(event('TRANSFER')).ok).toBe(true); // absent
    expect(validateEvent(withField(event('TRANSFER'), ['memo'], null)).ok).toBe(true); // null
    expect(validateEvent(withField(event('TRANSFER'), ['memo'], 'invest bonus')).ok).toBe(true);
    expect(validateEvent(withField(event('TRANSFER'), ['memo'], 42))).toEqual({ ok: false, code: 'INVALID_FIELD' });

    expect(validateEvent(event('MFS_CASHOUT')).ok).toBe(true);
    expect(validateEvent(withField(event('MFS_CASHOUT'), ['memo'], null)).ok).toBe(true);
    expect(validateEvent(withField(event('MFS_CASHOUT'), ['memo'], 7))).toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it('accepts every official enum value and rejects near-misses', () => {
    const segments = ['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL'];
    for (const segment of segments) {
      expect(validateEvent(withField(event('SIM_SWAP'), ['customer', 'segment'], segment)).ok, segment).toBe(true);
    }
    expect(validateEvent(withField(event('SIM_SWAP'), ['customer', 'segment'], 'student'))).toEqual({ ok: false, code: 'INVALID_FIELD' });

    const rails = ['NPSB', 'BEFTN', 'RTGS', 'INTERNAL'];
    for (const rail of rails) {
      expect(validateEvent(withField(event('TRANSFER'), ['rail'], rail)).ok, rail).toBe(true);
    }
    expect(validateEvent(withField(event('TRANSFER'), ['rail'], 'UPI'))).toEqual({ ok: false, code: 'INVALID_FIELD' });

    const ageBands = ['18-25', '26-35', '36-45', '46-59', '60+'];
    for (const age_band of ageBands) {
      expect(validateEvent(withField(event('SIM_SWAP'), ['customer', 'age_band'], age_band)).ok, age_band).toBe(true);
    }
    expect(validateEvent(withField(event('SIM_SWAP'), ['customer', 'age_band'], '65+'))).toEqual({ ok: false, code: 'INVALID_FIELD' });

    expect(validateEvent(withField(event('ANALYST_VERDICT'), ['verdict'], 'FRAUD')).ok).toBe(true);
    expect(validateEvent(withField(event('ANALYST_VERDICT'), ['verdict'], 'LEGIT')).ok).toBe(true);
    expect(validateEvent(withField(event('ANALYST_VERDICT'), ['verdict'], 'SUSPICIOUS'))).toEqual({ ok: false, code: 'INVALID_FIELD' });

    expect(validateEvent(withField(event('CARD_TXN'), ['entry_mode'], 'ONLINE')).ok).toBe(true);
    expect(validateEvent(withField(event('CARD_TXN'), ['entry_mode'], 'POS')).ok).toBe(true);
    expect(validateEvent(withField(event('CARD_TXN'), ['entry_mode'], 'CONTACTLESS'))).toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it('enforces integer amounts and non-negative customer metrics (§7.4, §7.5)', () => {
    expect(validateEvent(withField(event('BILL_PAY'), ['amount'], 100.5))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('BILL_PAY'), ['amount'], 0))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('BILL_PAY'), ['amount'], -1))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('BILL_PAY'), ['amount'], 1)).ok).toBe(true);

    expect(validateEvent(withField(event('SIM_SWAP'), ['customer', 'last_active_days'], -1))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('SIM_SWAP'), ['customer', 'avg_monthly_out'], 0)).ok).toBe(true); // "Can be 0"
    expect(validateEvent(withField(event('SIM_SWAP'), ['customer', 'account_age_days'], 2.5))).toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it('validates the SESSION_START config block deeply (§7.7, Rule Language §1.1)', () => {
    // Opening balance is a plain integer (§7.7) — may be negative, never fractional.
    expect(validateEvent(withField(event('SESSION_START'), ['config', 'accounts', 0, 'balance'], 1.5))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('SESSION_START'), ['config', 'hold_capacity_per_hour'], 2.5))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('SESSION_START'), ['config', 'rules', 'rules', 0, 'priority'], 'ten'))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(withField(event('SESSION_START'), ['config', 'rules', 'default', 'decision'], 'FREEZE'))).toEqual({ ok: false, code: 'INVALID_FIELD' });
    // Extra compiled-only keys inside a rule are ignored, never rejected (§7.2).
    const withCompiled = withField(event('SESSION_START'), ['config', 'rules', 'rules', 0, 'stop'], true);
    expect(validateEvent(withCompiled).ok).toBe(true);
  });

  it('ignores unknown properties inside nested blocks (§7.2)', () => {
    const payload = withField(event('TRANSFER'), ['customer', 'vip_score'], 99);
    const result = validateEvent(payload);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // customer survives, minus the unknown key
      expect(result.event).toHaveProperty('customer');
      const customer = (result.event as { customer: Record<string, unknown> }).customer;
      expect(customer).toEqual(CUSTOMER);
      expect(customer).not.toHaveProperty('vip_score');
    }

    const deep = withField(event('SESSION_START'), ['config', 'rules', 'rules', 0, 'compiled'], { condition: {} });
    expect(validateEvent(deep).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Unknown types and error codes (§8.4)
// ---------------------------------------------------------------------------

describe('error classification (§8.4)', () => {
  it('maps an unknown type string to UNKNOWN_TYPE', () => {
    expect(validateEvent(event('SWITCH_ORDER'))).toEqual({ ok: false, code: 'UNKNOWN_TYPE' });
    expect(validateEvent(event('transfer'))).toEqual({ ok: false, code: 'UNKNOWN_TYPE' });
    expect(validateEvent({ ...ENVELOPE, type: 'SESSION_STARTED' })).toEqual({ ok: false, code: 'UNKNOWN_TYPE' });
  });

  it('maps a missing type to MISSING_FIELD, a non-string type to INVALID_FIELD', () => {
    const noType = withoutField(event('SESSION_END'), ['type']);
    expect(validateEvent(noType)).toEqual({ ok: false, code: 'MISSING_FIELD' });
    expect(validateEvent({ ...ENVELOPE, type: 7 })).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent({ ...ENVELOPE, type: null })).toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it('maps a missing body to MISSING_FIELD and a non-object body to INVALID_FIELD', () => {
    expect(validateEvent(undefined)).toEqual({ ok: false, code: 'MISSING_FIELD' });
    expect(validateEvent(null)).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent([])).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent('TRANSFER')).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(42)).toEqual({ ok: false, code: 'INVALID_FIELD' });
    expect(validateEvent(true)).toEqual({ ok: false, code: 'INVALID_FIELD' });
  });

  it('never emits UNKNOWN_SESSION or UNKNOWN_ACCOUNT (not derivable in M2)', () => {
    const result = validateEvent(event('SESSION_END'));
    expect(result.ok).toBe(true);
    const failure = validateEvent(event('NOPE'));
    expect(failure.ok).toBe(false);
    if (!failure.ok) expect(['MALFORMED_JSON', 'MISSING_FIELD', 'INVALID_FIELD', 'UNKNOWN_TYPE']).toContain(failure.code);
  });

  it('produces the exact §8.4 body {"error":"<CODE>"} with no Zod internals', () => {
    const failure = validateEvent(event('SWITCH_ORDER'));
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      const body = validationErrorBody(failure);
      expect(body).toEqual({ error: 'UNKNOWN_TYPE' });
      expect(JSON.stringify(body)).toBe('{"error":"UNKNOWN_TYPE"}');
      expect(Object.keys(body)).toEqual(['error']);
    }
  });

  it('classifies issues by walking the input path', () => {
    // Direct classify() coverage: absent leaf -> MISSING_FIELD, present leaf -> INVALID_FIELD.
    const issues = [{ code: 'invalid_type', path: ['customer', 'id'], message: 'x' }] as never;
    expect(classify(issues, { customer: {} })).toBe('MISSING_FIELD');
    expect(classify(issues, { customer: { id: 7 } })).toBe('INVALID_FIELD');
    expect(classify(issues, { customer: null })).toBe('INVALID_FIELD');
    expect(classify([{ code: 'invalid_type', path: [], message: 'x' }] as never, 'nope')).toBe('INVALID_FIELD');
  });
});

// ---------------------------------------------------------------------------
// Official practice night (Night_Watch_Night_0.json)
// ---------------------------------------------------------------------------

describe('Night_0 practice payloads', () => {
  // The 7 real deliveries the desk sends: SESSION_START, LOGIN x2, SIM_SWAP,
  // RULES_UPDATE, TRANSFER, SESSION_END.
  const night0 = JSON.parse(
    readFileSync(new URL('../docs/specs/Night_Watch_Night_0.json', import.meta.url), 'utf8'),
  ) as { deliveries: Array<{ event: Record<string, unknown> }> };

  it('validates every real Night_0 delivery against its schema', () => {
    expect(night0.deliveries).toHaveLength(7);
    for (const { event: payload } of night0.deliveries) {
      const result = validateEvent(payload);
      expect(result.ok, `${payload.type}: ${result.ok ? '' : result.code}`).toBe(true);
    }
  });

  it('keeps declared fields and strips delivery-level extras (wave/status/body)', () => {
    const transfer = night0.deliveries.find((d) => d.event.type === 'TRANSFER');
    expect(transfer).toBeDefined();
    const result = validateEvent(transfer?.event);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.event).toHaveProperty('counterparty');
      expect(result.event).not.toHaveProperty('wave');
      expect(result.event).not.toHaveProperty('status');
      expect(result.event).not.toHaveProperty('body');
    }
  });
});

// ---------------------------------------------------------------------------
// Output typing
// ---------------------------------------------------------------------------

describe('typed output', () => {
  it('infers a narrowed NightEvent union from the discriminant', () => {
    const result = validateEvent(event('TRANSFER'));
    expect(result.ok).toBe(true);
    if (result.ok) {
      const nightEvent: NightEvent = result.event;
      expect(nightEvent.type).toBe('TRANSFER');
      // Type narrowing works at compile time; runtime sanity check:
      if (nightEvent.type === 'TRANSFER') expect(nightEvent.rail).toBe('NPSB');
    }
  });

  it('strips unknown keys so the output type matches the runtime object', () => {
    const result = validateEvent({ ...event('LOGIN'), extra_flag: true });
    expect(result.ok).toBe(true);
    if (result.ok) expect(Object.keys(result.event).sort()).toEqual(['geo', 'received_at', 'seq', 'session_id', 'success', 'ts', 'type', 'customer', 'device_id'].sort());
  });
});
