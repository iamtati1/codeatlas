import express from 'express';
import request from 'supertest';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createErrorHandler, describeError } from './errors.js';
import { createHostGuard, hostNameOf } from './host-guard.js';

const pool = { query: vi.fn(async () => ({ rows: [{ database: 'example' }] })) } as unknown as Pool;

describe('hostNameOf', () => {
    it('strips ports, lower-cases, and keeps IPv6 brackets', () => {
        expect(hostNameOf('LocalHost:4000')).toBe('localhost');
        expect(hostNameOf('127.0.0.1')).toBe('127.0.0.1');
        expect(hostNameOf('[::1]:4000')).toBe('[::1]');
        expect(hostNameOf('[::1')).toBeNull();
        expect(hostNameOf(undefined)).toBeNull();
        expect(hostNameOf('')).toBeNull();
    });
});

describe('host guard (DNS-rebinding protection)', () => {
    const app = createApp({ pool });

    it('accepts loopback host names, with or without a port', async () => {
        for (const host of ['localhost', 'localhost:4000', '127.0.0.1:4000', '[::1]:4000', 'LOCALHOST:5173']) {
            const response = await request(app).get('/api/health').set('Host', host);
            expect(response.status, host).toBe(200);
        }
    });

    it('rejects other host names on every route, including health checks', async () => {
        for (const path of ['/api/health', '/api/health/database', '/api/v1', '/api/v1/ai/status', '/api/v1/repositories']) {
            for (const host of ['attacker.example', 'attacker.example:4000', 'localhost.attacker.example', '127.0.0.1.nip.io']) {
                const response = await request(app).get(path).set('Host', host);
                expect(response.status, `${host}${path}`).toBe(403);
                expect(response.body.error.code).toBe('host_not_allowed');
            }
        }
        expect(pool.query).not.toHaveBeenCalled();
    });

    it('rejects a request with no usable Host header', () => {
        const next = vi.fn();
        const json = vi.fn();
        const response = { status: vi.fn(() => ({ json })) };
        createHostGuard()({ headers: {} } as never, response as never, next);
        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(403);
    });

    it('accepts configured host names in addition to loopback', async () => {
        const networked = createApp({ pool, allowedHosts: ['codeatlas.lan'] });
        expect((await request(networked).get('/api/health').set('Host', 'codeatlas.lan:4000')).status).toBe(200);
        expect((await request(networked).get('/api/health').set('Host', 'CodeAtlas.LAN')).status).toBe(200);
        expect((await request(networked).get('/api/health').set('Host', 'localhost:4000')).status).toBe(200);
        expect((await request(networked).get('/api/health').set('Host', 'other.lan')).status).toBe(403);
    });

    it('answers CORS preflight only for allowed hosts', async () => {
        const rejected = await request(app).options('/api/v1/repositories').set('Host', 'attacker.example').set('Origin', 'http://attacker.example');
        expect(rejected.status).toBe(403);
        expect(rejected.headers['access-control-allow-origin']).toBeUndefined();
    });
});

describe('security headers', () => {
    const app = createApp({ pool });

    it('sends nosniff, a deny-all CSP, no framing, no referrer, and no X-Powered-By', async () => {
        for (const path of ['/api/health', '/api/v1', '/api/v1/nope']) {
            const response = await request(app).get(path);
            expect(response.headers['x-content-type-options'], path).toBe('nosniff');
            expect(response.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
            expect(response.headers['x-frame-options']).toBe('DENY');
            expect(response.headers['referrer-policy']).toBe('no-referrer');
            expect(response.headers['x-powered-by']).toBeUndefined();
        }
    });

    it('also applies to rejected hosts', async () => {
        const response = await request(app).get('/api/health').set('Host', 'attacker.example');
        expect(response.headers['x-powered-by']).toBeUndefined();
    });
});

describe('unhandled error logging', () => {
    it('logs only the name, code and a bounded single-line message', async () => {
        const log = { error: vi.fn() };
        const secretish = Object.assign(new Error(`relation failed\n  near "SELECT" ${'x'.repeat(500)}`), {
            code: '42P01',
            parameters: ['ghp_supersecretvalue123456789'],
            body: { content: 'repository source' },
        });
        const app = express();
        app.get('/boom', () => {
            throw secretish;
        });
        app.use(createErrorHandler(log));

        const response = await request(app).get('/boom');
        expect(response.status).toBe(500);
        expect(response.body).toEqual({ error: { code: 'internal_error', message: 'An unexpected error occurred.' } });

        expect(log.error).toHaveBeenCalledTimes(1);
        const logged = log.error.mock.calls[0].map(String).join(' ');
        expect(logged).toContain('Error [42P01]: relation failed near "SELECT"');
        expect(logged).not.toContain('\n');
        expect(logged).not.toContain('ghp_');
        expect(logged).not.toContain('repository source');
        expect(logged).not.toContain('at '); // no stack frames
        expect(logged.length).toBeLessThan(300);
        for (const argument of log.error.mock.calls[0]) expect(typeof argument).toBe('string');
    });

    it('describes non-Error values without echoing them', () => {
        expect(describeError({ password: 'hunter2' })).toBe('non-error value (object)');
        expect(describeError('secret text')).toBe('non-error value (string)');
        expect(describeError(new TypeError('bad'))).toBe('TypeError: bad');
    });
});
