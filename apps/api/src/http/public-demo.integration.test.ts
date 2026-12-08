import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AiRuntime } from '../services/ai/provider.js';
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from '../test-support/database.js';
import { loadDemoConfig } from './demo-access.js';

/**
 * The public demo's privacy invariant on a real database: conversations
 * created before the switch to public mode (the owner's) stay private.
 */
describe.skipIf(!TEST_DATABASE_URL)('public read-only demo on PostgreSQL: conversation isolation', () => {
    const OWNER_PASSWORD = 'owner password, long enough';
    const SECRET = 's'.repeat(48);
    const SECRET_QUESTION = 'Owner-only question about the deployment checklist';
    let schema: TestSchema;
    let repositoryId: string;
    let conversationId: string;
    let app: ReturnType<typeof createApp>;
    const stream = vi.fn();

    const counts = async () =>
        (
            await schema.pool.query<{ conversations: number; messages: number; jobs: number }>(
                `SELECT (SELECT count(*)::int FROM conversations) AS conversations,
                        (SELECT count(*)::int FROM messages) AS messages,
                        (SELECT count(*)::int FROM ingestion_jobs) AS jobs`
            )
        ).rows[0]!;

    beforeAll(async () => {
        schema = await createTestSchema();
        const demo = loadDemoConfig(
            {
                AUTH_MODE: 'public',
                CODEATLAS_DEMO_PASSWORD: OWNER_PASSWORD,
                CODEATLAS_SESSION_SECRET: SECRET,
                CODEATLAS_INGEST_ALLOWLIST: 'iamtati1/codeatlas',
            },
            []
        )!;

        // The data a password-protected demo left behind: the demo user's repository and a conversation.
        const user = await schema.pool.query<{ id: string }>('INSERT INTO users (email) VALUES ($1) RETURNING id', [demo.email]);
        const repository = await schema.pool.query<{ id: string }>(
            `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url)
             VALUES ($1, 42, 'iamtati1/codeatlas', 'main', 'public', 'https://github.com/iamtati1/codeatlas') RETURNING id`,
            [user.rows[0]!.id]
        );
        repositoryId = repository.rows[0]!.id;
        const conversation = await schema.pool.query<{ id: string }>(
            'INSERT INTO conversations (user_id, repository_id, title) VALUES ($1, $2, $3) RETURNING id',
            [user.rows[0]!.id, repositoryId, SECRET_QUESTION]
        );
        conversationId = conversation.rows[0]!.id;
        await schema.pool.query("INSERT INTO messages (conversation_id, role, content, status) VALUES ($1, 'user', $2, 'complete')", [conversationId, SECRET_QUESTION]);

        const webDist = mkdtempSync(path.join(tmpdir(), 'codeatlas-web-'));
        writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><div id="root"></div>');
        const ai = { provider: { name: 'openai', stream }, timeoutMs: 1000 } as unknown as AiRuntime;
        app = createApp({ pool: schema.pool, demo, identity: { email: demo.email }, webDistDir: webDist, trustProxy: true, ai });
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    it('serves the repository itself to anonymous visitors', async () => {
        const response = await request(app).get('/api/v1/repositories');
        expect(response.status).toBe(200);
        expect(response.body.repositories.map((repository: { fullName: string }) => repository.fullName)).toEqual(['iamtati1/codeatlas']);
        expect(response.text).not.toContain(SECRET_QUESTION);
        expect((await request(app).get(`/api/v1/repositories/${repositoryId}`)).text).not.toContain(SECRET_QUESTION);
    });

    it('never lets anonymous visitors list or read the persisted conversation, even by its exact id', async () => {
        const before = await counts();
        for (const target of [
            `/api/v1/repositories/${repositoryId}/conversations`,
            `/api/v1/repositories/${repositoryId}/conversations/${conversationId}`,
            `/api/v1/REPOSITORIES/${repositoryId}/CONVERSATIONS/${conversationId}`,
        ]) {
            const response = await request(app).get(target);
            expect(response.status, target).toBe(403);
            expect(response.body.error.code, target).toBe('owner_only');
            expect(response.text, target).not.toContain(SECRET_QUESTION);
            expect(response.text, target).not.toContain(conversationId);
        }
        expect(await counts()).toEqual(before);
    });

    it('rejects anonymous conversation and question writes without creating rows or calling the provider', async () => {
        const before = await counts();
        const create = await request(app).post(`/api/v1/repositories/${repositoryId}/conversations`).send({ title: 'probe' });
        const ask = await request(app)
            .post(`/api/v1/repositories/${repositoryId}/conversations/${conversationId}/messages`)
            .send({ content: 'How are citations validated?' });
        const ingest = await request(app).post('/api/v1/repositories/ingestions').send({ owner: 'iamtati1', repo: 'codeatlas' });
        expect([create.status, ask.status, ingest.status]).toEqual([403, 403, 403]);
        expect(await counts()).toEqual(before);
        expect(stream).not.toHaveBeenCalled();
    });

    it('still gives the signed-in owner their conversation', async () => {
        const signIn = await request(app).post('/api/v1/demo/session').send({ password: OWNER_PASSWORD });
        const cookie = (signIn.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

        const list = await request(app).get(`/api/v1/repositories/${repositoryId}/conversations`).set('Cookie', cookie);
        expect(list.status).toBe(200);
        expect(list.body.conversations.map((conversation: { id: string }) => conversation.id)).toEqual([conversationId]);

        // And the anonymous view is unchanged afterwards.
        expect((await request(app).get(`/api/v1/repositories/${repositoryId}/conversations`)).status).toBe(403);
    });
});
