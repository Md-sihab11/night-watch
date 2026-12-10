import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app.js';

describe('GET /health', () => {
  it('returns HTTP 200 with the exact body {"status":"ok"}', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    // Official contract: Problem Statement §5 — no extra fields allowed.
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('stays lightweight (no database connection required)', async () => {
    const started = Date.now();
    const response = await request(app).get('/health');
    const elapsed = Date.now() - started;

    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(1000);
  });
});
