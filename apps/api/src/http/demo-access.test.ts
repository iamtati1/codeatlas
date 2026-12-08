import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { ConfigError, loadServerConfig } from '../config.js';
import {
    createIngestionPolicy,
    createQuestionLimiter,
    createRateLimiter,
    createSessionToken,
    DEMO_COOKIE,
    isValidSessionToken,
    loadDemoConfig,
    passwordMatches,
    type DemoConfig,
} from './demo-access.js';
import { WEB_CONTENT_SECURITY_POLICY } from './web-app.js';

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
        const limiter = createQuestionLimiter({ loginAttemptsPer15Minutes: 10, questionsPerHourPerClient: 2, questionsPerDay: 3, ingestionsPerDay: 1 });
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
