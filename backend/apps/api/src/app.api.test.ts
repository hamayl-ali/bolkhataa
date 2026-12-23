import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';

describe('BolKhata API /health', () => {
  const app = createApp();

  it('returns ok status, supported languages, and echoes x-request-id', async () => {
    const res = await request(app)
      .get('/health')
      .set('x-request-id', 'req-test-001');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-test-001');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('bolkhata-api');
    expect(res.body.supportedLanguages.length).toBeGreaterThanOrEqual(5);
  });
});
