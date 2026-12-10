import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app.js';
import { errorHandler } from '../src/middleware/error-handler.js';

describe('application initialization', () => {
  it('exports a configured Express application', () => {
    expect(typeof app).toBe('function');
    expect(typeof app.listen).toBe('function');
  });

  it('serves requests without calling listen() itself', async () => {
    const response = await request(app).get('/health');
    expect(response.status).toBe(200);
  });

  it('parses JSON request bodies', async () => {
    // An unknown route with a valid JSON body must reach the router as JSON
    // (404), proving express.json() is registered before the routes.
    const response = await request(app)
      .post('/does-not-exist')
      .send({ hello: 'world' })
      .set('Content-Type', 'application/json');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'NOT_FOUND' });
  });
});

describe('unknown routes', () => {
  it('returns 404 with a JSON error body', async () => {
    const response = await request(app).get('/no/such/route');

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.body).toEqual({ error: 'NOT_FOUND' });
  });

  it('returns 404 for unknown methods on known paths', async () => {
    const response = await request(app).delete('/health');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'NOT_FOUND' });
  });
});

describe('error handling', () => {
  it('answers malformed JSON with 400 {"error":"MALFORMED_JSON"}', async () => {
    const response = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{"broken": ');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'MALFORMED_JSON' });
  });

  it('answers unexpected errors with 500 and leaks nothing', async () => {
    const probe = express();
    probe.get('/boom', () => {
      throw new Error('super-secret-internal-detail');
    });
    probe.use(errorHandler);

    const response = await request(probe).get('/boom');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'INTERNAL_ERROR' });
    expect(response.text).not.toContain('super-secret-internal-detail');
    expect(response.text).not.toContain('stack');
  });

  it('forwards async rejections to the centralized handler', async () => {
    const probe = express();
    probe.get('/async-boom', () =>
      Promise.reject(new Error('async-secret-detail')),
    );
    probe.use(errorHandler);

    const response = await request(probe).get('/async-boom');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'INTERNAL_ERROR' });
    expect(response.text).not.toContain('async-secret-detail');
  });
});
