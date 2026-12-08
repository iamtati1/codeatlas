import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createErrorHandler } from './errors.js';
import { ConfigError, loadServerConfig } from '../config.js';
import {
    createIngestionPolicy,
    createQuestionLimiter,
    createDemoGate,
    createRateLimiter,
    createSessionToken,
    DEFAULT_DEMO_LIMITS,
    DEMO_COOKIE,
    isValidSessionToken,
    loadDemoConfig,
    passwordMatches,
    type DemoConfig,
} from './demo-access.js';
import { WEB_CONTENT_SECURITY_POLICY } from './web-app.js';
import type { AiRuntime } from '../services/ai/provider.js';

const PASSWORD = 'correct horse battery staple';
const SECRET = 'a'.repeat(48);

const demoEnv = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
    AUTH_MODE: 'demo',
    CODEATLAS_DEMO_PASSWORD: PASSWORD,
    CODEATLAS_SESSION_SECRET: SECRET,
    CODEATLAS_INGEST_ALLOWLIST: 'iamtati1/codeatlas',
    ...overrides,
});

function demoConfig(overrides: Partial<DemoConfig> = {}): DemoConfig {
    const config = loadDemoConfig(demoEnv(), []);
    return { ...config!, ...overrides };
}

function webDist(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'codeatlas-web-'));
    mkdirSync(path.join(dir, 'assets'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>CodeAtlas</title><div id="root"></div>');
    writeFileSync(path.join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
    return dir;
}

function demoApp(demo = demoConfig(), pool: Partial<Pool> = { query: vi.fn() } as Partial<Pool>) {
    return createApp({ pool: pool as Pool, demo, identity: { email: demo.email }, webDistDir: webDist(), trustProxy: true });
}

async function signIn(app: ReturnType<typeof demoApp>) {
    const response = await request(app).post('/api/v1/demo/session').send({ password: PASSWORD });
    expect(response.status).toBe(200);
    return (response.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
}

describe('demo configuration', () => {
    it('is off unless AUTH_MODE=demo', () => {
        expect(loadDemoConfig({ AUTH_MODE: 'development' }, [])).toBeNull();
        expect(loadDemoConfig({}, [])).toBeNull();
    });

    it('requires a strong password and session secret, without echoing them', () => {
        const problems: string[] = [];
        loadDemoConfig({ AUTH_MODE: 'demo', CODEATLAS_DEMO_PASSWORD: 'short-pass', CODEATLAS_SESSION_SECRET: 'tiny-secret' }, problems);
        expect(problems).toEqual([
            'AUTH_MODE=demo needs CODEATLAS_DEMO_PASSWORD with at least 12 characters.',
            'AUTH_MODE=demo needs CODEATLAS_SESSION_SECRET with at least 32 characters (use a random value).',
        ]);
        expect(problems.join(' ')).not.toMatch(/short-pass|tiny-secret/);
    });

    it('parses the ingestion allowlist and rejects anything that is not owner/repo', () => {
        expect(loadDemoConfig(demoEnv({ CODEATLAS_INGEST_ALLOWLIST: ' IamTati1/CodeAtlas , acme/lib ' }), [])!.ingestAllowlist).toEqual([
            'iamtati1/codeatlas',
            'acme/lib',
        ]);
        const problems: string[] = [];
        loadDemoConfig(demoEnv({ CODEATLAS_INGEST_ALLOWLIST: 'https://github.com/acme/lib' }), problems);
        expect(problems[0]).toMatch(/CODEATLAS_INGEST_ALLOWLIST/);
    });

    it('needs the built web app, uses PORT when API_PORT is unset, and accepts Render’s host name', () => {
        const base = { DATABASE_URL: 'postgresql://localhost/x', API_HOST: '0.0.0.0', CODEATLAS_ALLOW_NETWORK: 'true' };
        expect(() => loadServerConfig({ ...base, ...demoEnv(), RENDER_EXTERNAL_HOSTNAME: 'codeatlas.onrender.com' })).toThrow(/CODEATLAS_WEB_DIST/);

        const config = loadServerConfig({
            ...base,
            ...demoEnv(),
            CODEATLAS_WEB_DIST: '/srv/web',
            PORT: '10000',
            RENDER_EXTERNAL_HOSTNAME: 'CodeAtlas.onrender.com',
            CODEATLAS_TRUST_PROXY: 'true',
        });
        expect(config.port).toBe(10000);
        expect(config.allowedHosts).toEqual(['codeatlas.onrender.com']);
        expect(config.trustProxy).toBe(true);
        expect(config.demo?.email).toBe('demo@codeatlas.invalid');
        // API_PORT still wins locally.
        expect(loadServerConfig({ DATABASE_URL: 'x', API_PORT: '4000', PORT: '10000' }).port).toBe(4000);
    });

    it('reports demo problems through the normal configuration error', () => {
        expect(() => loadServerConfig({ DATABASE_URL: 'x', AUTH_MODE: 'demo', CODEATLAS_WEB_DIST: '/srv/web' })).toThrow(ConfigError);
    });
});

describe('demo sessions', () => {
    it('accepts a signed, unexpired token only', () => {
        const now = 1_000_000;
        const token = createSessionToken(SECRET, now + 60_000);
        expect(isValidSessionToken(SECRET, token, now)).toBe(true);
        expect(isValidSessionToken(SECRET, token, now + 60_000)).toBe(false);
        expect(isValidSessionToken('b'.repeat(48), token, now)).toBe(false);
        expect(isValidSessionToken(SECRET, token.replace(/^\d+/, String(now + 999_999_999)), now)).toBe(false);
        expect(isValidSessionToken(SECRET, 'garbage', now)).toBe(false);
        expect(isValidSessionToken(SECRET, undefined, now)).toBe(false);
    });

    it('compares passwords exactly', () => {
        expect(passwordMatches(PASSWORD, PASSWORD)).toBe(true);
        expect(passwordMatches(PASSWORD, `${PASSWORD} `)).toBe(false);
        expect(passwordMatches(PASSWORD, '')).toBe(false);
    });
});

describe('demo gate (HTTP)', () => {
    it('keeps every /api/v1 route behind the password, but not the health checks', async () => {
        const app = demoApp();

        expect((await request(app).get('/api/health')).status).toBe(200);
        for (const path of ['/api/v1/repositories', '/api/v1/ai/status', '/api/v1/ingestions']) {
            const response = await request(app).get(path);
            expect(response.status, path).toBe(401);
            expect(response.body.error.code, path).toBe('demo_login_required');
        }
        const ingest = await request(app).post('/api/v1/repositories/ingestions').send({ owner: 'iamtati1', repo: 'codeatlas' });
        expect(ingest.status).toBe(401);

        const session = await request(app).get('/api/v1/demo/session');
        expect(session.body).toEqual({ mode: 'demo', authenticated: false });
    });

    it('signs in with the password and sets a first-party HttpOnly cookie', async () => {
        const app = demoApp();

        const wrong = await request(app).post('/api/v1/demo/session').send({ password: 'not it' });
        expect(wrong.status).toBe(401);
        expect(wrong.body.error.code).toBe('invalid_demo_password');
        expect(wrong.headers['set-cookie']).toBeUndefined();

        const response = await request(app).post('/api/v1/demo/session').set('X-Forwarded-Proto', 'https').send({ password: PASSWORD });
        expect(response.status).toBe(200);
        const cookie = (response.headers['set-cookie'] as unknown as string[])[0]!;
        expect(cookie).toMatch(new RegExp(`^${DEMO_COOKIE}=`));
        expect(cookie).toContain('HttpOnly');
        expect(cookie).toContain('SameSite=Lax');
        expect(cookie).toContain('Secure');
        // Neither secret appears in any response.
        expect(JSON.stringify(response.body) + cookie).not.toContain(PASSWORD);
        expect(JSON.stringify(response.body) + cookie).not.toContain(SECRET);

        const value = cookie.split(';')[0]!;
        expect((await request(app).get('/api/v1/demo/session').set('Cookie', value)).body).toEqual({ mode: 'demo', authenticated: true });
        expect((await request(app).get('/api/v1/ai/status').set('Cookie', value)).status).toBe(200);
    });

    it('limits sign-in attempts per client', async () => {
        const app = demoApp();
        for (let attempt = 0; attempt < 10; attempt++) {
            expect((await request(app).post('/api/v1/demo/session').send({ password: 'guess' })).status).toBe(401);
        }
        const blocked = await request(app).post('/api/v1/demo/session').send({ password: PASSWORD });
        expect(blocked.status).toBe(429);
        expect(blocked.headers['retry-after']).toBeDefined();
    });

    it('refuses repositories outside the allowlist before queuing anything', async () => {
        const query = vi.fn().mockResolvedValue({ rows: [{ id: 'u1', email: 'demo@codeatlas.invalid' }] });
        const app = demoApp(demoConfig(), { query } as Partial<Pool>);
        const cookie = await signIn(app);

        const response = await request(app).post('/api/v1/repositories/ingestions').set('Cookie', cookie).send({ owner: 'torvalds', repo: 'linux' });
        expect(response.status).toBe(403);
        expect(response.body.error).toEqual({ code: 'ingestion_not_allowed', message: 'This demo only analyzes iamtati1/codeatlas.' });
        // Only the demo user upsert ran; no job was inserted.
        expect(query.mock.calls.every(([sql]) => !String(sql).includes('ingestion_jobs'))).toBe(true);
    });

    it('serves the web app with its own content security policy, and keeps /api answers as JSON', async () => {
        const app = demoApp();

        const page = await request(app).get('/repositories/abc/dependencies');
        expect(page.status).toBe(200);
        expect(page.text).toContain('<div id="root">');
        expect(page.headers['content-security-policy']).toBe(WEB_CONTENT_SECURITY_POLICY);
        expect(page.headers['cache-control']).toBe('no-cache');

        const asset = await request(app).get('/assets/index-abc123.js');
        expect(asset.status).toBe(200);
        expect(asset.headers['cache-control']).toContain('immutable');

        const missing = await request(app).get('/api/nope');
        expect(missing.status).toBe(404);
        expect(missing.headers['content-type']).toMatch(/json/);
        expect(missing.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    });

    it('behind a platform proxy, answers health checks for any Host but guards everything else', async () => {
        const app = createApp({ pool: { query: vi.fn() } as unknown as Pool, allowedHosts: ['codeatlas.onrender.com'], trustProxy: true });
        expect((await request(app).get('/api/health').set('Host', '10.0.0.5:10000')).status).toBe(200);
        expect((await request(app).get('/api/v1').set('Host', 'evil.example')).status).toBe(403);
        expect((await request(app).get('/api/v1').set('Host', 'codeatlas.onrender.com')).status).toBe(200);
    });
});

describe('demo limits', () => {
    it('counts per key in fixed windows', () => {
        let time = 0;
        const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: () => time });
        expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([0, 0, 1]);
        expect(limiter.take('b')).toBe(0);
        time = 1000;
        expect(limiter.take('a')).toBe(0);
    });

    it('allows only allowlisted repositories, a few times a day', () => {
        const policy = createIngestionPolicy(demoConfig({ limits: { ...demoConfig().limits, ingestionsPerDay: 2 } }));
        expect(() => policy('IamTati1', 'CodeAtlas')).not.toThrow();
        expect(() => policy('acme', 'lib')).toThrow(/only analyzes iamtati1\/codeatlas/);
        expect(() => policy('iamtati1', 'codeatlas')).not.toThrow();
        expect(() => policy('iamtati1', 'codeatlas')).toThrow(/daily ingestion limit/);
        expect(() => createIngestionPolicy(demoConfig({ ingestAllowlist: [] }))('iamtati1', 'codeatlas')).toThrow(/does not ingest/);
    });

    it('limits questions per client per hour and in total per day', () => {
        const limiter = createQuestionLimiter({ ...DEFAULT_DEMO_LIMITS, questionsPerHourPerClient: 2, questionsPerDay: 3 });
        const run = (ip: string) => {
            const next = vi.fn();
            limiter({ ip } as never, { setHeader: vi.fn() } as never, next);
            const error = next.mock.calls[0]?.[0] as { status?: number; message?: string } | undefined;
            return error ? `${error.status} ${error.message}` : 'ok';
        };
        expect(run('1.1.1.1')).toBe('ok');
        expect(run('1.1.1.1')).toBe('ok');
        expect(run('1.1.1.1')).toMatch(/^429 .*per hour/);
        expect(run('2.2.2.2')).toBe('ok');
        expect(run('3.3.3.3')).toMatch(/^429 .*daily question limit/);
    });
});

describe('public read-only demo (AUTH_MODE=public): security invariants', () => {
    const OWNER_PASSWORD = 'owner password, long enough';
    const ID = '11111111-1111-4111-8111-111111111111';
    const CONVERSATION = '22222222-2222-4222-8222-222222222222';
    const publicEnv = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
        AUTH_MODE: 'public',
        CODEATLAS_INGEST_ALLOWLIST: 'iamtati1/codeatlas',
        ...overrides,
    });
    const publicConfig = (overrides: Record<string, string | undefined> = {}) => {
        const problems: string[] = [];
        const config = loadDemoConfig(publicEnv(overrides), problems);
        expect(problems).toEqual([]);
        return config!;
    };
    const withOwner = () => publicConfig({ CODEATLAS_DEMO_PASSWORD: OWNER_PASSWORD, CODEATLAS_SESSION_SECRET: SECRET });

    /** A pool that records SQL; only the demo user upsert returns a row. */
    function pool(fail = false) {
        const query = vi.fn(async (sql: string) => {
            if (fail) throw Object.assign(new Error('relation "secret_table" does not exist at /srv/app/db.ts'), { code: '42P01' });
            return String(sql).includes('INSERT INTO users')
                ? { rows: [{ id: 'u1', email: 'demo@codeatlas.invalid' }], rowCount: 1 }
                : { rows: [], rowCount: 0 };
        });
        return { query } as unknown as Pool & { query: typeof query };
    }
    const touched = (db: ReturnType<typeof pool>, pattern: RegExp) => db.query.mock.calls.some(([sql]) => pattern.test(String(sql)));

    function publicApp(demo: DemoConfig, db = pool()) {
        const stream = vi.fn();
        const ai = { provider: { name: 'openai', stream }, timeoutMs: 1000 } as unknown as AiRuntime;
        const app = createApp({ pool: db, demo, identity: { email: demo.email }, webDistDir: webDist(), trustProxy: true, ai });
        return { app, db, stream };
    }

    async function ownerCookie(app: ReturnType<typeof publicApp>['app']) {
        const response = await request(app).post('/api/v1/demo/session').send({ password: OWNER_PASSWORD });
        expect(response.status).toBe(200);
        return (response.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    }

    const send = (app: ReturnType<typeof publicApp>['app'], method: string, path: string, body?: object) => {
        const call = (request(app) as unknown as Record<string, (path: string) => request.Test>)[method]!(path);
        return body ? call.send(body) : call;
    };

    describe('configuration', () => {
        it('needs no password; an optional owner password must be strong and signed', () => {
            expect(publicConfig()).toMatchObject({ access: 'public', password: '' });
            const short: string[] = [];
            loadDemoConfig(publicEnv({ CODEATLAS_DEMO_PASSWORD: 'short', CODEATLAS_SESSION_SECRET: SECRET }), short);
            expect(short).toEqual(['CODEATLAS_DEMO_PASSWORD (the owner password in AUTH_MODE=public) needs at least 12 characters, or leave it unset.']);
            const unsigned: string[] = [];
            loadDemoConfig(publicEnv({ CODEATLAS_DEMO_PASSWORD: OWNER_PASSWORD }), unsigned);
            expect(unsigned).toEqual(['AUTH_MODE=public with an owner password needs CODEATLAS_SESSION_SECRET with at least 32 characters (use a random value).']);
        });

        it('refuses any attempt to open AI to visitors', () => {
            for (const env of [publicEnv({ CODEATLAS_PUBLIC_AI: 'true' }), demoEnv({ CODEATLAS_PUBLIC_AI: 'yes' })]) {
                const problems: string[] = [];
                loadDemoConfig(env, problems);
                expect(problems).toContain('CODEATLAS_PUBLIC_AI is not supported: AI answers are always off for anonymous visitors. Remove it or set it to "false".');
            }
            expect(publicConfig({ CODEATLAS_PUBLIC_AI: 'false' })).not.toHaveProperty('publicAi');
        });
    });

    describe('anonymous visitors', () => {
        it('can load the workspace and read the analyzed repository data', async () => {
            const { app } = publicApp(publicConfig());
            for (const path of ['/', '/repositories', `/repositories/${ID}/dependencies?file=src%2Fa.ts`, '/graph', '/owner']) {
                const page = await request(app).get(path);
                expect(page.status, path).toBe(200);
                expect(page.text, path).toContain('<div id="root">');
            }
            expect((await request(app).get('/api/v1/demo/session')).body).toEqual({ mode: 'public', authenticated: false, readOnly: true, ownerSignIn: false });
            expect((await request(app).get('/api/v1/repositories')).body).toEqual({ repositories: [] });
            expect((await request(app).get('/api/v1/ingestions')).status).toBe(200);
            expect((await request(app).head('/api/v1/repositories')).status).toBe(200);
        });

        it('cannot list, read, enumerate, create or ask in conversations, by any method or path spelling', async () => {
            const { app, db, stream } = publicApp(publicConfig());
            const attempts: Array<[string, string, object?]> = [
                ['get', `/api/v1/repositories/${ID}/conversations`],
                ['get', `/api/v1/repositories/${ID}/conversations/${CONVERSATION}`],
                ['head', `/api/v1/repositories/${ID}/conversations`],
                ['get', `/api/v1/repositories/${ID}/conversations/`],
                ['get', `/api/v1/REPOSITORIES/${ID}/CONVERSATIONS`],
                ['get', `/api/v1/Repositories/${ID}/Conversations/${CONVERSATION}`],
                ['get', `/api/v1/repositories/not-a-uuid/conversations/also-not`],
                ['post', `/api/v1/repositories/${ID}/conversations`, {}],
                ['post', `/api/v1/repositories/${ID}/conversations/${CONVERSATION}/messages`, { content: 'How are citations validated?' }],
                ['post', `/api/v1/REPOSITORIES/${ID}/CONVERSATIONS/${CONVERSATION}/MESSAGES`, { content: 'x' }],
                ['delete', `/api/v1/repositories/${ID}/conversations/${CONVERSATION}`],
                ['put', `/api/v1/repositories/${ID}/conversations/${CONVERSATION}`, {}],
            ];
            for (const [method, path, body] of attempts) {
                const response = await send(app, method, path, body);
                expect(response.status, `${method} ${path}`).toBe(403);
                if (method !== 'head') expect(response.body.error.code, `${method} ${path}`).toBe('owner_only');
                expect(response.text ?? '', `${method} ${path}`).not.toMatch(/conversation_id|"title"|"messages"|"role"/);
            }
            expect(touched(db, /conversations|messages|message_citations/i)).toBe(false);
            expect(stream).not.toHaveBeenCalled();
        });

        it('cannot write anything else either: every method fails closed with no database write', async () => {
            const { app, db } = publicApp(publicConfig());
            const writes: Array<[string, string, object?]> = [
                ['post', '/api/v1/repositories/ingestions', { owner: 'iamtati1', repo: 'codeatlas' }],
                ['post', '/api/v1/repositories/ingestions', { owner: 'torvalds', repo: 'linux' }],
                ['post', `/api/v1/repositories/${ID}/ingestions`],
                ['delete', `/api/v1/repositories/${ID}`],
                ['put', `/api/v1/repositories/${ID}`, {}],
                ['patch', '/api/v1/ingestions', {}],
                ['post', '/api/v1/some-future-route', { anything: true }],
                ['delete', '/api/v1/demo-admin/reset'],
            ];
            for (const [method, path, body] of writes) {
                const response = await send(app, method, path, body);
                expect(response.status, `${method} ${path}`).toBe(403);
                expect(response.body.error.code, `${method} ${path}`).toBe('read_only_demo');
            }
            // A method-override header is not honoured.
            const overridden = await request(app).post('/api/v1/repositories/ingestions').set('X-HTTP-Method-Override', 'GET').send({ owner: 'iamtati1', repo: 'codeatlas' });
            expect(overridden.status).toBe(403);
            expect(touched(db, /ingestion_jobs|INSERT INTO repositories|UPDATE|DELETE/i)).toBe(false);
        });

        it('see AI described accurately as off, and cannot reach the provider', async () => {
            const { app, stream } = publicApp(publicConfig());
            expect((await request(app).get('/api/v1/ai/status')).body).toEqual({
                enabled: false,
                provider: null,
                reason: 'public_demo',
                message:
                    'CodeAtlas includes an AI assistant that answers from the repository’s own code with cited sources. It is turned off in this public demo, so anonymous visits cannot run up API costs.',
            });
            expect(stream).not.toHaveBeenCalled();
        });

        it('fail closed with forged, tampered, expired or foreign session cookies', async () => {
            const { app, stream } = publicApp(withOwner());
            const foreign = createSessionToken('b'.repeat(48), Date.now() + 60_000);
            const expired = createSessionToken(SECRET, Date.now() - 1);
            const tampered = createSessionToken(SECRET, Date.now() + 60_000).replace(/\.(.)/, (_, c: string) => `.${c === 'A' ? 'B' : 'A'}`);
            for (const value of [foreign, expired, tampered, '9999999999999.x', '', 'undefined']) {
                const cookie = `${DEMO_COOKIE}=${encodeURIComponent(value)}`;
                expect((await request(app).get(`/api/v1/repositories/${ID}/conversations`).set('Cookie', cookie)).status, value).toBe(403);
                expect((await request(app).post('/api/v1/repositories/ingestions').set('Cookie', cookie).send({ owner: 'iamtati1', repo: 'codeatlas' })).status, value).toBe(403);
                expect((await request(app).get('/api/v1/demo/session').set('Cookie', cookie)).body.authenticated, value).toBe(false);
            }
            expect(stream).not.toHaveBeenCalled();
        });

        it('get safe errors: no SQL, paths or stacks', async () => {
            const { app } = publicApp(publicConfig(), pool(true));
            const failed = await request(app).get('/api/v1/repositories');
            expect(failed.status).toBe(500);
            expect(failed.body).toEqual({ error: { code: 'internal_error', message: 'An unexpected error occurred.' } });
            expect(failed.text).not.toMatch(/secret_table|\/srv\/|42P01|at /);
        });

        it('are rate limited before any work, while health checks are not', async () => {
            const { app, db } = publicApp(publicConfig({ CODEATLAS_PUBLIC_API_REQUESTS_PER_10_MINUTES: '3' }));
            for (let index = 0; index < 3; index++) expect((await request(app).get('/api/v1/ai/status')).status).toBe(200);
            db.query.mockClear();
            const blocked = await request(app).get('/api/v1/repositories');
            expect(blocked.status).toBe(429);
            expect(blocked.headers['retry-after']).toBeDefined();
            expect(db.query).not.toHaveBeenCalled();
            expect((await request(app).get('/api/health')).status).toBe(200);
        });
    });

    describe('owner', () => {
        it('has no sign-in at all without an owner password', async () => {
            const { app } = publicApp(publicConfig());
            const response = await request(app).post('/api/v1/demo/session').send({ password: OWNER_PASSWORD });
            expect(response.status).toBe(404);
            expect(response.headers['set-cookie']).toBeUndefined();
        });

        it('signs in, regains conversations, AI and allowlisted ingestion, and signs out to anonymous again', async () => {
            const { app } = publicApp(withOwner());
            expect((await request(app).post('/api/v1/demo/session').send({ password: 'wrong password!!' })).status).toBe(401);
            const cookie = await ownerCookie(app);

            expect((await request(app).get('/api/v1/demo/session').set('Cookie', cookie)).body).toEqual({ mode: 'public', authenticated: true, readOnly: false, ownerSignIn: true });
            expect((await request(app).get(`/api/v1/repositories/${ID}/conversations`).set('Cookie', cookie)).status).not.toBe(403);
            expect((await request(app).get('/api/v1/ai/status').set('Cookie', cookie)).body).toMatchObject({ enabled: true, provider: 'openai' });
            const other = await request(app).post('/api/v1/repositories/ingestions').set('Cookie', cookie).send({ owner: 'torvalds', repo: 'linux' });
            expect(other.body.error.code).toBe('ingestion_not_allowed');

            const out = await request(app).delete('/api/v1/demo/session').set('Cookie', cookie);
            expect(out.status).toBe(204);
            expect((out.headers['set-cookie'] as unknown as string[])[0]).toMatch(/Max-Age=0/);
            // Without the cookie the same client is anonymous again.
            expect((await request(app).get(`/api/v1/repositories/${ID}/conversations`)).status).toBe(403);
        });

        it('does not leak into anonymous requests or other deployments', async () => {
            const { app } = publicApp(withOwner());
            await ownerCookie(app);
            // A sign-in elsewhere grants nothing to a request without the cookie.
            expect((await request(app).get(`/api/v1/repositories/${ID}/conversations`)).status).toBe(403);
            // A cookie signed for another deployment's secret is refused.
            const elsewhere = publicApp(publicConfig({ CODEATLAS_DEMO_PASSWORD: OWNER_PASSWORD, CODEATLAS_SESSION_SECRET: 'c'.repeat(48) })).app;
            const foreignCookie = await ownerCookie(elsewhere);
            expect((await request(app).get(`/api/v1/repositories/${ID}/conversations`).set('Cookie', foreignCookie)).status).toBe(403);
        });

        it('cannot be brute-forced: sign-in attempts are throttled per client', async () => {
            const { app } = publicApp(withOwner());
            for (let attempt = 0; attempt < 10; attempt++) {
                expect((await request(app).post('/api/v1/demo/session').send({ password: `guess number ${attempt}` })).status).toBe(401);
            }
            expect((await request(app).post('/api/v1/demo/session').send({ password: OWNER_PASSWORD })).status).toBe(429);
        });

        it('gets safe errors for malformed and oversized bodies', async () => {
            const { app } = publicApp(withOwner());
            const cookie = await ownerCookie(app);
            const malformed = await request(app).post('/api/v1/repositories/ingestions').set('Cookie', cookie).set('Content-Type', 'application/json').send('{"owner":');
            expect(malformed.status).toBe(400);
            expect(malformed.body.error.code).toBe('invalid_json');
            const huge = await request(app).post('/api/v1/repositories/ingestions').set('Cookie', cookie).send({ owner: 'x'.repeat(1_100_000), repo: 'y' });
            expect(huge.status).toBe(413);
            expect(huge.body.error.code).toBe('payload_too_large');
        });
    });

    it('keeps routes added later behind the gate (deny by default)', async () => {
        const demo = publicConfig();
        const app = express();
        app.use('/api/v1', createDemoGate(demo));
        const handler = vi.fn((_request: express.Request, response: express.Response) => response.json({ reached: true }));
        app.post('/api/v1/new-feature', handler);
        app.delete('/api/v1/new-feature/:id', handler);
        app.get('/api/v1/new-feature', handler);
        app.get('/api/v1/repositories/:id/conversations/export', handler);
        app.use(createErrorHandler());

        expect((await request(app).post('/api/v1/new-feature').send({})).status).toBe(403);
        expect((await request(app).delete('/api/v1/new-feature/1')).status).toBe(403);
        expect((await request(app).get('/api/v1/repositories/1/conversations/export')).status).toBe(403);
        expect(handler).not.toHaveBeenCalled();
        expect((await request(app).get('/api/v1/new-feature')).status).toBe(200);
    });

    it('leaves the password-protected mode and local development unchanged', async () => {
        const app = demoApp();
        expect((await request(app).get('/api/v1/repositories')).status).toBe(401);
        expect((await request(app).get('/api/v1/demo/session')).body).toEqual({ mode: 'demo', authenticated: false });

        const local = createApp({ pool: pool() as unknown as Pool, identity: { email: 'dev@example.com' } });
        expect((await request(local).get('/api/v1/demo/session')).status).toBe(404);
        expect((await request(local).get(`/api/v1/repositories/${ID}/conversations`)).status).not.toBe(403);
    });
});
