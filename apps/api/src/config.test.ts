import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { ConfigError, DEFAULT_HOST, DEFAULT_OPENAI_MODEL, isLoopbackHost, loadServerConfig } from './config.js';
import { AI_DISABLED_MESSAGE, createAiStatusRouter, requireAi } from './http/ai.js';
import { createErrorHandler } from './http/errors.js';
import { listen } from './http/listen.js';
import type { AiRuntime } from './services/ai/provider.js';

const BASE = { DATABASE_URL: 'postgresql://localhost/example' };
const problemsOf = (env: NodeJS.ProcessEnv) => {
    try {
        loadServerConfig(env);
        return [];
    } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        return (error as ConfigError).problems;
    }
};

describe('loadServerConfig', () => {
    it('defaults to localhost binding, no GitHub token, and AI disabled', () => {
        const config = loadServerConfig(BASE);
        expect(config).toMatchObject({
            host: DEFAULT_HOST,
            port: 4000,
            allowNetwork: false,
            githubToken: null,
            ai: { provider: null, timeoutMs: 60_000 },
        });
        expect(DEFAULT_HOST).toBe('127.0.0.1');
    });

    it('accepts other loopback hosts without the network flag', () => {
        for (const host of ['127.0.0.1', '127.0.0.2', '::1', 'localhost']) {
            expect(loadServerConfig({ ...BASE, API_HOST: host }).host).toBe(host);
            expect(isLoopbackHost(host)).toBe(true);
        }
    });

    it('refuses a non-loopback host unless network access is explicitly enabled', () => {
        for (const host of ['0.0.0.0', '::', '192.168.1.20']) {
            expect(problemsOf({ ...BASE, API_HOST: host })[0]).toMatch(/CODEATLAS_ALLOW_NETWORK=true/);
        }
        const network = { ...BASE, CODEATLAS_ALLOW_NETWORK: 'true', CODEATLAS_ALLOWED_HOSTS: 'codeatlas.lan' };
        expect(loadServerConfig({ ...network, API_HOST: '0.0.0.0' })).toMatchObject({
            host: '0.0.0.0',
            allowNetwork: true,
        });
        // The flag alone does not change the host.
        expect(loadServerConfig(network).host).toBe('127.0.0.1');
    });

    it('accepts only loopback Host names by default; network mode must name its host names', () => {
        expect(loadServerConfig(BASE).allowedHosts).toEqual([]);
        expect(
            loadServerConfig({ ...BASE, CODEATLAS_ALLOWED_HOSTS: ' CodeAtlas.LAN, 192.168.1.20 ,,[fe80::1] ' }).allowedHosts
        ).toEqual(['codeatlas.lan', '192.168.1.20', '[fe80::1]']);

        expect(problemsOf({ ...BASE, API_HOST: '0.0.0.0', CODEATLAS_ALLOW_NETWORK: 'true' })).toEqual([
            expect.stringMatching(/CODEATLAS_ALLOW_NETWORK=true also needs CODEATLAS_ALLOWED_HOSTS/),
        ]);
        expect(problemsOf({ ...BASE, CODEATLAS_ALLOW_NETWORK: 'true', CODEATLAS_ALLOWED_HOSTS: ' , ' })).toHaveLength(1);

        for (const invalid of ['*.example.com', 'http://codeatlas.lan', 'codeatlas.lan:4000', 'a b', '-bad.lan', 'evil/x']) {
            const problems = problemsOf({ ...BASE, CODEATLAS_ALLOWED_HOSTS: invalid });
            expect(problems, invalid).toHaveLength(1);
            expect(problems[0]).toMatch(/CODEATLAS_ALLOWED_HOSTS contains an invalid host name/);
        }
    });

    it('validates numbers, flags and the database URL, reporting every problem', () => {
        const problems = problemsOf({ API_PORT: '70000', SHUTDOWN_TIMEOUT_MS: 'soon', CODEATLAS_ALLOW_NETWORK: 'yes' });
        expect(problems).toHaveLength(4);
        expect(problems.join('\n')).toMatch(/API_PORT/);
        expect(problems.join('\n')).toMatch(/SHUTDOWN_TIMEOUT_MS/);
        expect(problems.join('\n')).toMatch(/CODEATLAS_ALLOW_NETWORK/);
        expect(problems.join('\n')).toMatch(/DATABASE_URL is required/);
    });

    it('reads a GitHub token without ever echoing an invalid one', () => {
        const valid = `ghp_${'a'.repeat(36)}`;
        expect(loadServerConfig({ ...BASE, GITHUB_TOKEN: ` ${valid} ` }).githubToken).toBe(valid);

        const secret = 'not a token: s3cr3t-value';
        const problems = problemsOf({ ...BASE, GITHUB_TOKEN: secret });
        expect(problems).toEqual(['GITHUB_TOKEN is set but is not a valid GitHub token format.']);
        expect(JSON.stringify(problems)).not.toContain('s3cr3t');
    });

    it('keeps AI disabled by default: unset, empty or "disabled"', () => {
        for (const value of [undefined, '', 'disabled', ' Disabled ']) {
            expect(loadServerConfig({ ...BASE, CODEATLAS_AI_PROVIDER: value }).ai).toEqual({ provider: null, timeoutMs: 60_000, openai: null });
        }
        // OpenAI settings are ignored while AI is disabled; no key is needed.
        expect(loadServerConfig({ ...BASE, OPENAI_MODEL: 'not a model!' }).ai.openai).toBeNull();
        expect(problemsOf({ ...BASE, CODEATLAS_AI_TIMEOUT_MS: '10' })[0]).toMatch(/CODEATLAS_AI_TIMEOUT_MS/);
    });

    it('rejects providers that are not compiled in, without echoing the value or falling back', () => {
        for (const value of ['fake', 'anthropic', 'sk-proj-pasted-into-the-wrong-variable']) {
            const problems = problemsOf({ ...BASE, CODEATLAS_AI_PROVIDER: value, OPENAI_API_KEY: 'sk-test-0123456789abcdefghij' });
            expect(problems).toEqual(['CODEATLAS_AI_PROVIDER is not an available provider. Available: openai; or "disabled" (the default) to keep AI off.']);
            expect(JSON.stringify(problems)).not.toContain(value);
        }
    });

    it('selects OpenAI with a key, using the default model unless OPENAI_MODEL is set', () => {
        const key = 'sk-test-0123456789abcdefghij';
        expect(loadServerConfig({ ...BASE, CODEATLAS_AI_PROVIDER: 'openai', OPENAI_API_KEY: key }).ai).toEqual({
            provider: 'openai',
            timeoutMs: 60_000,
            openai: { apiKey: key, model: DEFAULT_OPENAI_MODEL },
        });
        expect(loadServerConfig({ ...BASE, CODEATLAS_AI_PROVIDER: ' OpenAI ', OPENAI_API_KEY: key, OPENAI_MODEL: ' gpt-5.4 ' }).ai.openai).toEqual({ apiKey: key, model: 'gpt-5.4' });
        expect(loadServerConfig({ ...BASE, CODEATLAS_AI_PROVIDER: 'openai', OPENAI_API_KEY: key, OPENAI_MODEL: 'ft:gpt-5.4-mini:org:name:abc123' }).ai.openai?.model).toBe('ft:gpt-5.4-mini:org:name:abc123');
        expect(DEFAULT_OPENAI_MODEL).toBe('gpt-5.4-mini');
    });

    it('fails clearly when OpenAI is selected without a key, without echoing secrets', () => {
        expect(problemsOf({ ...BASE, CODEATLAS_AI_PROVIDER: 'openai' })).toEqual([
            'CODEATLAS_AI_PROVIDER=openai needs OPENAI_API_KEY. Set it in .env, or set CODEATLAS_AI_PROVIDER=disabled.',
        ]);
        expect(problemsOf({ ...BASE, CODEATLAS_AI_PROVIDER: 'openai', OPENAI_API_KEY: '   ' })[0]).toMatch(/needs OPENAI_API_KEY/);

        const malformed = 'sk-s3cr3t value with spaces';
        const problems = problemsOf({ ...BASE, CODEATLAS_AI_PROVIDER: 'openai', OPENAI_API_KEY: malformed });
        expect(problems).toEqual(['OPENAI_API_KEY is set but is not a valid OpenAI API key format.']);
        expect(JSON.stringify(problems)).not.toContain('s3cr3t');
    });

    it('rejects an invalid OPENAI_MODEL', () => {
        for (const model of ['gpt 5', '-gpt', 'gpt/../../x', 'x'.repeat(129)]) {
            expect(problemsOf({ ...BASE, CODEATLAS_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test-0123456789abcdefghij', OPENAI_MODEL: model })[0]).toMatch(/OPENAI_MODEL must be/);
        }
    });
});

describe('listen', () => {
    let server: Server | undefined;
    afterEach(async () => {
        await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
        server = undefined;
    });

    it('binds only to the configured loopback address by default', async () => {
        const config = loadServerConfig({ ...BASE, API_PORT: '0' });
        server = await listen(express(), { host: config.host, port: config.port });
        const address = server.address();
        expect(typeof address === 'object' && address?.address).toBe('127.0.0.1');
    });
});

describe('AI availability', () => {
    const appWith = (ai: AiRuntime | null) => {
        const app = express();
        app.use('/api/v1', createAiStatusRouter(ai));
        app.post('/api/v1/needs-ai', requireAi(ai), (_request, response) => response.json({ ok: true }));
        app.use(createErrorHandler({ error: () => undefined }));
        return app;
    };

    it('reports AI as disabled and rejects AI requests with 503 ai_disabled', async () => {
        const app = appWith(null);
        const status = await request(app).get('/api/v1/ai/status');
        expect(status.body).toEqual({ enabled: false, provider: null, reason: 'not_configured', message: AI_DISABLED_MESSAGE });

        const rejected = await request(app).post('/api/v1/needs-ai');
        expect(rejected.status).toBe(503);
        expect(rejected.body.error).toEqual({ code: 'ai_disabled', message: AI_DISABLED_MESSAGE });
    });

    it('reports the provider name only, when one is configured', async () => {
        const provider = { name: 'test-provider', stream: async function* () {} };
        const app = appWith({ provider, timeoutMs: 1_000 });
        expect((await request(app).get('/api/v1/ai/status')).body).toEqual({ enabled: true, provider: 'test-provider', reason: null });
        expect((await request(app).post('/api/v1/needs-ai')).status).toBe(200);
    });
});
