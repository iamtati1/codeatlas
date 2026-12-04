import request from 'supertest';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';

describe('request body errors', () => {
    const log = { error: vi.fn() };
    const app = createApp({ pool: { query: vi.fn() } as unknown as Pool, identity: null, log });

    it('rejects a body over the 1 MB limit with 413, not a logged 500', async () => {
        const response = await request(app)
            .post('/api/v1/repositories/ingestions')
            .set('Content-Type', 'application/json')
            .send(`{"owner":"${'a'.repeat(1_100_000)}"}`);
        expect(response.status).toBe(413);
        expect(response.body).toEqual({ error: { code: 'payload_too_large', message: 'The request body is too large.' } });
        expect(log.error).not.toHaveBeenCalled();
    });

    it('rejects an unsupported Content-Encoding with 415', async () => {
        const response = await request(app)
            .post('/api/v1/repositories/ingestions')
            .set('Content-Type', 'application/json')
            .set('Content-Encoding', 'unknown-codec')
            .send('{}');
        expect(response.status).toBe(415);
        expect(response.body.error.code).toBe('unsupported_encoding');
        expect(log.error).not.toHaveBeenCalled();
    });

    it('still reports malformed JSON as 400 invalid_json', async () => {
        const response = await request(app).post('/api/v1/repositories/ingestions').set('Content-Type', 'application/json').send('{"owner":');
        expect(response.status).toBe(400);
        expect(response.body.error.code).toBe('invalid_json');
    });
});
