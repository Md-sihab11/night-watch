import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import type { DecisionPipeline } from '../../src/routes/decision.routes.js';
import type { StoredResponse } from '../../src/db/documents.js';
import { createOrderingEngine } from '../../src/ordering/engine.js';
import { MemoryOrderingStore } from '../helpers/memory-ordering-store.js';

const validEvent = {
  session_id: 'S-1',
  seq: 1,
  type: 'TRANSFER',
  ts: '2026-12-10T23:30:00+06:00',
  received_at: '2026-12-10T23:30:00+06:00',
  customer: {
    id: 'C-1',
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 100,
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
};

const successResponse: StoredResponse = {
  decision: 'APPROVE',
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
  facts: { 'event.amount': 1_000 },
};

describe('POST /decide integration boundary', () => {
  it('connects the HTTP route to M4 bootstrap, ordering, and duplicate replay', async () => {
    const acknowledgement: StoredResponse = {
      decision: 'ACK',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
    };
    const engine = createOrderingEngine({
      store: new MemoryOrderingStore(),
      processor: async () => ({ status: 200, body: acknowledgement }),
    });
    const app = createApp(engine);
    const start = {
      session_id: 'S-http',
      seq: 1,
      type: 'SESSION_START',
      ts: '2026-12-10T22:30:00+06:00',
      received_at: '2026-12-10T22:30:00+06:00',
      config: {
        night_start: '2026-12-10T22:30:00+06:00',
        night_end: '2026-12-11T04:00:00+06:00',
        hold_capacity_per_hour: 1,
        gap_timeout_ms: 0,
        accounts: [],
        rules: {
          version: 'R-1',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [],
        },
      },
    };

    const started = await request(app).post('/decide').send(start);
    const next = {
      session_id: 'S-http',
      seq: 2,
      type: 'SESSION_END',
      ts: '2026-12-10T23:00:00+06:00',
      received_at: '2026-12-10T23:00:00+06:00',
    };
    const first = await request(app).post('/decide').send(next);
    const duplicate = await request(app).post('/decide').send(next);

    expect(started.status).toBe(200);
    expect(started.body).toEqual(acknowledgement);
    expect(first.status).toBe(200);
    expect(duplicate.status).toBe(first.status);
    expect(duplicate.body).toEqual(first.body);
  });

  it('validates, strips unknown fields, and returns the processor decision', async () => {
    const process = vi.fn(async () => ({ status: 200, body: successResponse }));
    const pipeline: DecisionPipeline = { process };
    const response = await request(createApp(pipeline))
      .post('/decide')
      .send({ ...validEvent, unlisted: 'ignored' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual(successResponse);
    expect(process).toHaveBeenCalledOnce();
    expect(process.mock.calls[0]?.[0]).not.toHaveProperty('unlisted');
  });

  it('returns structured validation errors for invalid and incomplete requests', async () => {
    const process = vi.fn(async () => ({ status: 200, body: successResponse }));
    const app = createApp({ process });

    const invalid = await request(app).post('/decide').send({ ...validEvent, amount: -1 });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({ error: 'INVALID_FIELD' });

    const missing = await request(app).post('/decide').send({ ...validEvent, seq: undefined });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: 'MISSING_FIELD' });
    expect(process).not.toHaveBeenCalled();
  });

  it('forwards processor failures to the shared internal-error response', async () => {
    const pipeline: DecisionPipeline = {
      process: async () => {
        throw new Error('database connection detail');
      },
    };

    const response = await request(createApp(pipeline)).post('/decide').send(validEvent);

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'INTERNAL_ERROR' });
    expect(response.text).not.toContain('database connection detail');
  });

  it('forwards M4 validation and ordering statuses without converting them to success', async () => {
    const pipeline: DecisionPipeline = {
      process: async () => ({ status: 409, body: { error: 'STALE_SEQ' } }),
    };
    const response = await request(createApp(pipeline)).post('/decide').send(validEvent);

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'STALE_SEQ' });
  });

  it('keeps the existing health endpoint available', async () => {
    const response = await request(createApp()).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });
});
