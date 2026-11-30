
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import type { Pool } from 'pg';
import { createApp } from './app.js';

describe('CodeAtlas API', () => {
    const mockPool = {
        query: vi.fn(),
    };

    const app = createApp({
        pool: mockPool as unknown as Pool,
    });

    it('returns a successful API health check', async () => {
        const response = await request(app).get('/api/health');

        expect(response.status).toBe(200);
        expect(response.body.status).toBe('ok');
        expect(response.body.service).toBe('codeatlas-api');
        expect(response.body.timestamp).toBeDefined();
    });

    it('returns API information', async () => {
        const response = await request(app).get('/api/v1');

        expect(response.status).toBe(200);
        expect(response.body.name).toBe('CodeAtlas API');
        expect(response.body.version).toBe('0.1.0');
    });

    it('returns database health when the database responds', async () => {
        mockPool.query.mockResolvedValueOnce({
            rows: [{ database: 'codeatlas_dev' }],
        });

        const response = await request(app).get('/api/health/database');

        expect(response.status).toBe(200);
        expect(response.body.status).toBe('ok');
        expect(response.body.database).toBe('codeatlas_dev');
    });

    it('returns 503 when the database is unavailable', async () => {
        mockPool.query.mockRejectedValueOnce(
            new Error('Database connection failed')
        );

        const response = await request(app).get('/api/health/database');

        expect(response.status).toBe(503);
        expect(response.body.status).toBe('error');
        expect(response.body.message).toBe(
            'Database connection unavailable.'
        );
    });
});
