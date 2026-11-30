
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createErrorHandler } from './errors.js';
import {
    createIdentityMiddleware,
    getRequestUser,
    loadDevelopmentIdentity,
    requireUser,
} from './identity.js';

const ENABLED = {
    NODE_ENV: 'development',
    AUTH_MODE: 'development',
    CODEATLAS_DEV_USER_EMAIL: 'Dev@Example.test',
};

describe('loadDevelopmentIdentity', () => {
    it('is enabled only when all three conditions hold', () => {
        expect(loadDevelopmentIdentity(ENABLED)).toEqual({
            enabled: true,
            identity: { email: 'dev@example.test' },
        });
    });

    it.each([
        ['AUTH_MODE missing', { ...ENABLED, AUTH_MODE: undefined }],
        ['AUTH_MODE not development', { ...ENABLED, AUTH_MODE: 'production' }],
        ['NODE_ENV unset', { ...ENABLED, NODE_ENV: undefined }],
        ['NODE_ENV production', { ...ENABLED, NODE_ENV: 'production' }],
        ['NODE_ENV test', { ...ENABLED, NODE_ENV: 'test' }],
        ['NODE_ENV differently cased', { ...ENABLED, NODE_ENV: 'Development' }],
        ['email missing', { ...ENABLED, CODEATLAS_DEV_USER_EMAIL: undefined }],
        ['email blank', { ...ENABLED, CODEATLAS_DEV_USER_EMAIL: '   ' }],
        ['email invalid', { ...ENABLED, CODEATLAS_DEV_USER_EMAIL: 'not-an-email' }],
        ['nothing configured', {}],
    ])('is disabled when %s', (_label, env) => {
        const resolution = loadDevelopmentIdentity(env);

        expect(resolution.enabled).toBe(false);
        expect(resolution).toHaveProperty('reason');
    });
});

describe('identity middleware', () => {
    function appWith(identity: { email: string } | null, query = vi.fn()) {
        const app = express();
        app.use(createIdentityMiddleware({ query } as never, identity));
        app.get('/protected', requireUser, (_request, response) => {
            response.json({ user: getRequestUser(response) });
        });
        app.get('/public', (_request, response) => {
            response.json({ ok: true });
        });
        app.use(createErrorHandler({ error: vi.fn() }));
        return app;
    }

    it('returns 401 on protected routes when no identity is configured', async () => {
        const query = vi.fn();
        const app = appWith(null, query);

        const response = await request(app).get('/protected');

        expect(response.status).toBe(401);
        expect(response.body).toEqual({
            error: { code: 'unauthenticated', message: expect.any(String) },
        });
        expect(query).not.toHaveBeenCalled();
        expect((await request(app).get('/public')).status).toBe(200);
    });

    it('attaches the development user, upserting it once', async () => {
        const query = vi.fn().mockResolvedValue({ rows: [{ id: 'user-1', email: 'dev@example.test' }] });
        const app = appWith({ email: 'dev@example.test' }, query);

        const first = await request(app).get('/protected');
        const second = await request(app).get('/protected');

        expect(first.body).toEqual({ user: { id: 'user-1', email: 'dev@example.test' } });
        expect(second.status).toBe(200);
        expect(query).toHaveBeenCalledTimes(1);
        expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO users'), ['dev@example.test']);
    });

    it('retries the upsert after a database failure', async () => {
        const query = vi
            .fn()
            .mockRejectedValueOnce(new Error('database unavailable'))
            .mockResolvedValue({ rows: [{ id: 'user-1', email: 'dev@example.test' }] });
        const app = appWith({ email: 'dev@example.test' }, query);

        expect((await request(app).get('/protected')).status).toBe(500);
        expect((await request(app).get('/protected')).status).toBe(200);
        expect(query).toHaveBeenCalledTimes(2);
    });
});
