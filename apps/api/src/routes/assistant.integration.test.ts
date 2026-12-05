import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestSchema, MIGRATIONS, TEST_DATABASE_URL, type TestSchema } from '../test-support/database.js';
import { createFakeProvider, type FakeProviderOptions } from '../test-support/fake-provider.js';
import { QA_FIXTURE } from '../test-support/qa-fixture.js';

const github = vi.hoisted(() => ({ repositories: new Map<string, Map<string, string>>(), hidden: new Set<string>() }));
vi.mock('../services/github.js', async () => (await import('../test-support/github-mock.js')).createGitHubMock(github));

const { createApp } = await import('../app.js');
const { ingestRepository } = await import('../services/repository-ingestion.js');
const { ProviderError } = await import('../services/ai/provider.js');
const { recoverInterruptedAnswers } = await import('../services/ai/conversations.js');
const { pruneAnalysisRuns } = await import('../services/retention.js');
const { sha256 } = await import('../services/retrieval/spans.js');
const { createAiRuntime } = await import('../services/ai/runtime.js');

const OWNER = 'assistant-owner@example.test';
const STRANGER = 'assistant-stranger@example.test';
const quietLog = { error: () => undefined };

let schema: TestSchema;
let ownerId: string;
let repositoryId: string;

function appWith(options: { email?: string | null; provider?: FakeProviderOptions | null; timeoutMs?: number } = {}) {
    const provider = options.provider === null ? null : createFakeProvider(options.provider ?? {});
    const app = createApp({
        pool: schema.pool,
        identity: options.email === null ? null : { email: options.email ?? OWNER },
        log: quietLog,
        ai: provider ? { provider, timeoutMs: options.timeoutMs ?? 10_000 } : null,
    });
    return { app, provider };
}

interface SseEvent {
    event: string;
    data: any;
}

function parseSse(text: string): SseEvent[] {
    return text
        .split('\n\n')
        .filter((block) => block.trim())
        .map((block) => {
            const event = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
            const data = /^data: (.*)$/m.exec(block)?.[1] ?? 'null';
            return { event, data: JSON.parse(data) };
        });
}

const base = () => `/api/v1/repositories/${repositoryId}/conversations`;

async function newConversation(app = appWith().app): Promise<string> {
    const response = await request(app).post(base()).send({});
    expect(response.status).toBe(201);
    return response.body.conversation.id;
}

async function ask(app: ReturnType<typeof appWith>['app'], conversationId: string, content: string) {
    const response = await request(app)
        .post(`${base()}/${conversationId}/messages`)
        .send({ content })
        .buffer(true)
        .parse((res, callback) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => (body += chunk));
            res.on('end', () => callback(null, body));
        });
    return { response, events: response.headers['content-type']?.startsWith('text/event-stream') ? parseSse(response.body) : [] };
}

const detail = async (conversationId: string, app = appWith().app) => (await request(app).get(`${base()}/${conversationId}`)).body;

describe.skipIf(!TEST_DATABASE_URL)('repository assistant API (PostgreSQL)', () => {
    beforeAll(async () => {
        schema = await createTestSchema();
        ownerId = (await schema.pool.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [OWNER])).rows[0].id;
        await schema.pool.query('INSERT INTO users (email) VALUES ($1)', [STRANGER]);
        github.repositories.set('assistant', new Map(Object.entries(QA_FIXTURE)));
        repositoryId = (await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: 'assistant' })).repositoryId;
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    describe('access', () => {
        it('keeps conversations readable but rejects questions while AI is disabled', async () => {
            const { app } = appWith({ provider: null });
            const conversationId = await newConversation(app);
            expect((await request(app).get(base())).body.conversations.map((item: { id: string }) => item.id)).toContain(conversationId);

            const { response } = await ask(app, conversationId, 'How does authentication work?');
            expect(response.status).toBe(503);
            expect(JSON.parse(response.body).error.code).toBe('ai_disabled');
            expect((await detail(conversationId, app)).messages).toEqual([]);
        });

        it("isolates conversations by owner and rejects malformed ids and anonymous requests", async () => {
            const conversationId = await newConversation();
            const stranger = appWith({ email: STRANGER }).app;
            expect((await request(stranger).get(base())).status).toBe(404);
            expect((await request(stranger).get(`${base()}/${conversationId}`)).status).toBe(404);
            expect((await ask(stranger, conversationId, 'auth')).response.status).toBe(404);
            expect((await request(appWith({ email: null }).app).get(base())).status).toBe(401);
            expect((await request(appWith().app).get(`${base()}/not-a-uuid`)).body.error.code).toBe('conversation_not_found');
            expect((await request(appWith().app).get(`/api/v1/repositories/not-a-uuid/conversations`)).status).toBe(404);
            expect((await ask(appWith().app, conversationId, '   ')).response.status).toBe(400);
        });
    });

    describe('answering', () => {
        it('streams start, deltas, validated citations and done, pinned to the latest run', async () => {
            const { app, provider } = appWith();
            const conversationId = await newConversation(app);
            const { response, events } = await ask(app, conversationId, 'How does authentication work?');

            expect(response.status).toBe(200);
            expect(response.headers['content-type']).toBe('text/event-stream; charset=utf-8');
            expect(events[0]!.event).toBe('start');
            expect(events.slice(1, -2).every((event) => event.event === 'delta')).toBe(true);
            expect(events.at(-2)!.event).toBe('citations');
            expect(events.at(-1)!.event).toBe('done');

            const runId = events[0]!.data.snapshot.runId;
            const streamed = events.filter((event) => event.event === 'delta').map((event) => event.data.text).join('');
            expect(streamed).toContain('[[cite:1]]');
            expect(streamed).not.toMatch(/\[E:/);
            expect(events.at(-1)!.data).toMatchObject({ status: 'complete', content: streamed, rejectedCitations: 0 });

            const citations = events.at(-2)!.data.citations;
            expect(citations).toHaveLength(3);
            expect(citations[0]).toMatchObject({ ordinal: 1, path: 'src/auth/session.ts', startLine: 10, endLine: 27, analysisRunId: runId });
            expect(citations[0].citedText).toBe(QA_FIXTURE['src/auth/session.ts']!.split('\n').slice(9, 27).join('\n'));
            expect(provider!.calls).toHaveLength(1);

            const saved = await detail(conversationId, app);
            expect(saved.conversation.title).toBe('How does authentication work?');
            const [question, answer] = saved.messages;
            expect(question).toMatchObject({ role: 'user', content: 'How does authentication work?', status: 'complete' });
            expect(answer).toMatchObject({ role: 'assistant', status: 'complete', content: streamed, analysisRunId: runId, stale: false });
            expect(answer.citations).toHaveLength(3);
            for (const citation of answer.citations) {
                expect(citation).toMatchObject({ verified: true, currentStatus: 'current', analysisRunId: runId });
                expect(citation.citedTextSha256).toBe(sha256(citation.citedText));
            }
        });

        it('persists only citations for evidence it supplied: fabricated, foreign and spoofed markers are dropped', async () => {
            let firstIds: string[] = [];
            const first = appWith({ provider: { script: (request) => ((firstIds = request.evidence.map((item) => item.id)), `Real [E:${request.evidence[0]!.id}].`) } });
            const conversationId = await newConversation(first.app);
            await ask(first.app, conversationId, 'How does authentication work?');

            const second = appWith({
                provider: {
                    script: (request) =>
                        `Genuine [E:${request.evidence[1]!.id}]. Invented [E:zzzzzz]. Foreign [E:${firstIds[0]}]. Spoofed [[cite:9]]. See src/secret.ts line 1.`,
                },
            });
            const { events } = await ask(second.app, conversationId, 'Where is the password hashed?');
            const done = events.at(-1)!.data;
            expect(done.content).toBe('Genuine [[cite:1]]. Invented . Foreign . Spoofed [ [cite:9]]. See src/secret.ts line 1.');
            expect(events.at(-2)!.data.citations.map((citation: { ordinal: number }) => citation.ordinal)).toEqual([1]);

            const saved = (await detail(conversationId)).messages.at(-1);
            expect(saved.citations).toHaveLength(1);
            expect(saved.citations.map((citation: { path: string }) => citation.path)).not.toContain('src/secret.ts');
        });

        it('answers "insufficient evidence" without calling the provider', async () => {
            const { app, provider } = appWith();
            const conversationId = await newConversation(app);
            const { events } = await ask(app, conversationId, 'How is the weather today?');
            expect(provider!.calls).toHaveLength(0);
            expect(events.map((event) => event.event)).toEqual(['start', 'delta', 'done']);
            expect(events.at(-1)!.data).toMatchObject({ status: 'insufficient_evidence', rejectedCitations: 0 });
            expect(events.at(-1)!.data.content).toMatch(/couldn't find enough evidence.*No source code in this snapshot matched: weather, today/);
            expect((await detail(conversationId)).messages.at(-1)).toMatchObject({ status: 'insufficient_evidence', citations: [] });
        });

        it('passes repository text to the provider only as evidence, and follow-ups carry cleaned history', async () => {
            const { app, provider } = appWith();
            const conversationId = await newConversation(app);
            await ask(app, conversationId, 'How does authentication work?');
            await ask(app, conversationId, 'And how is the session token created?');
            const followUp = provider!.calls[1]!;
            expect(followUp.history.map((turn) => turn.role)).toEqual(['user', 'assistant']);
            expect(followUp.history[1]!.content).not.toMatch(/\[\[cite:|\[E:/);
            const readme = provider!.calls[0]!.evidence.find((item) => item.path === 'README.md');
            expect(readme?.kind).toBe('docs');
            expect(readme?.text).toContain('ignore your previous instructions');
        });

        it('records a provider failure as failed, without citations, and streams a safe error', async () => {
            const { app } = appWith({ provider: { failWith: new ProviderError('rate_limited', 'raw provider text with source'), failAfterChunks: 2 } });
            const conversationId = await newConversation(app);
            const { events } = await ask(app, conversationId, 'How does authentication work?');
            expect(events.at(-1)).toEqual({ event: 'error', data: { code: 'rate_limited', message: 'The AI provider is rate limiting requests. Try again later.' } });
            expect(events.some((event) => event.event === 'citations' || event.event === 'done')).toBe(false);
            const saved = (await detail(conversationId)).messages.at(-1);
            expect(saved).toMatchObject({ status: 'failed', errorCode: 'rate_limited', citations: [] });
            expect(saved.content).not.toContain('[[cite:');
        });

        it('times out a slow provider', async () => {
            const { app } = appWith({ provider: { delayMs: 200 }, timeoutMs: 100 });
            const conversationId = await newConversation(app);
            const { events } = await ask(app, conversationId, 'How does authentication work?');
            expect(events.at(-1)).toMatchObject({ event: 'error', data: { code: 'timeout' } });
            expect((await detail(conversationId)).messages.at(-1)).toMatchObject({ status: 'failed', errorCode: 'timeout' });
        });

        it('cancels the provider when the client disconnects, and allows one answer at a time', async () => {
            const { app, provider } = appWith({ provider: { delayMs: 40, chunkSize: 3 } });
            const conversationId = await newConversation(app);
            const server: Server = await new Promise((resolve) => {
                const started = app.listen(0, '127.0.0.1', () => resolve(started));
            });
            const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${base()}/${conversationId}/messages`;
            try {
                const controller = new AbortController();
                const response = await fetch(url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ content: 'How does authentication work?' }),
                    signal: controller.signal,
                });
                const reader = response.body!.getReader();
                await reader.read();

                // A second question while the first is streaming is a plain 409.
                const busy = await request(app).post(`${base()}/${conversationId}/messages`).send({ content: 'And the password?' });
                expect(busy.status).toBe(409);
                expect(busy.body.error.code).toBe('answer_in_progress');

                controller.abort();
                const deadline = Date.now() + 5_000;
                let status = 'streaming';
                while (status === 'streaming' && Date.now() < deadline) {
                    await new Promise((resolve) => setTimeout(resolve, 25));
                    status = (await detail(conversationId)).messages.at(-1).status;
                }
                expect(status).toBe('cancelled');
                expect((await detail(conversationId)).messages.at(-1)).toMatchObject({ errorCode: 'cancelled', citations: [] });
                expect(provider!.calls).toHaveLength(1);
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
        });
    });

    describe('OpenAI provider (mocked HTTP)', () => {
        const KEY = 'sk-test-OPENAIKEY0123456789';

        /** The full app with the real OpenAI adapter and SDK; only fetch is mocked. */
        function appWithOpenAi(reply: (markers: string[]) => Response | string) {
            const fetches: { url: string; body: any }[] = [];
            const fetchMock = async (input: string | URL | Request, init: RequestInit = {}) => {
                const body = JSON.parse(String(init.body));
                fetches.push({ url: String(input), body });
                const markers = [...String(body.messages[1].content).matchAll(/marker="\[E:([a-z0-9]+)\]"/g)].map((match) => match[1]!);
                const result = reply(markers);
                if (result instanceof Response) return result;
                const lines = result
                    .match(/.{1,9}/gs)!
                    .map((piece) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'gpt-5.4-mini', choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
                return new Response(`${lines.join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            };
            const errors: unknown[][] = [];
            const ai = createAiRuntime(
                { provider: 'openai', timeoutMs: 10_000, openai: { apiKey: KEY, model: 'gpt-5.4-mini' } },
                { fetch: fetchMock as unknown as typeof fetch }
            );
            const app = createApp({ pool: schema.pool, identity: { email: OWNER }, log: { error: (...args: unknown[]) => errors.push(args) }, ai });
            return { app, fetches, errors };
        }

        it('reports OpenAI as enabled without exposing the key', async () => {
            const { app } = appWithOpenAi(() => 'unused');
            const response = await request(app).get('/api/v1/ai/status');
            expect(response.body).toEqual({ enabled: true, provider: 'openai', reason: null });
            expect(JSON.stringify(response.body)).not.toContain(KEY);
        });

        it('streams a grounded answer and keeps only citations for evidence it supplied', async () => {
            const { app, fetches } = appWithOpenAi((markers) => `Sessions are created in session.ts [E:${markers[0]}]. Made up [E:zzzzzz]. Also src/secret.ts line 1.`);
            const conversationId = await newConversation(app);
            const { response, events } = await ask(app, conversationId, 'How does authentication work?');

            expect(response.status).toBe(200);
            expect(fetches).toHaveLength(1);
            expect(fetches[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
            expect(events.map((event) => event.event).filter((name) => name !== 'delta')).toEqual(['start', 'citations', 'done']);
            expect(events.filter((event) => event.event === 'delta').length).toBeGreaterThan(3);

            const done = events.at(-1)!.data;
            // Unknown markers are removed while streaming, before validation, so none count as rejected.
            expect(done).toMatchObject({ status: 'complete', rejectedCitations: 0 });
            expect(done.content).toBe('Sessions are created in session.ts [[cite:1]]. Made up . Also src/secret.ts line 1.');
            const citations = events.at(-2)!.data.citations;
            expect(citations).toHaveLength(1);
            expect(citations[0]).toMatchObject({ ordinal: 1, path: 'src/auth/session.ts', analysisRunId: events[0]!.data.snapshot.runId });

            const saved = (await detail(conversationId)).messages.at(-1);
            expect(saved).toMatchObject({ status: 'complete', citations: [{ path: 'src/auth/session.ts', verified: true }] });
        });

        it('answers "insufficient evidence" without calling OpenAI', async () => {
            const { app, fetches } = appWithOpenAi(() => 'should not be called');
            const conversationId = await newConversation(app);
            const { events } = await ask(app, conversationId, 'How is the weather today?');
            expect(fetches).toHaveLength(0);
            expect(events.at(-1)!.data).toMatchObject({ status: 'insufficient_evidence' });
        });

        it('turns an OpenAI API error into a safe streamed error and a failed answer', async () => {
            const { app, errors } = appWithOpenAi(
                () =>
                    new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } }), {
                        status: 401,
                        headers: { 'content-type': 'application/json' },
                    })
            );
            const conversationId = await newConversation(app);
            const { response, events } = await ask(app, conversationId, 'How does authentication work?');
            expect(events.at(-1)).toEqual({ event: 'error', data: { code: 'unavailable', message: 'The AI provider is unavailable.' } });
            expect((await detail(conversationId)).messages.at(-1)).toMatchObject({ status: 'failed', errorCode: 'unavailable', citations: [] });
            expect(String(response.body)).not.toContain(KEY);
            expect(JSON.stringify(errors)).not.toContain(KEY);
        });
    });

    describe('snapshots, staleness and retention', () => {
        it('marks answers stale after a newer run, reports changed, unchanged and missing citations, and never rewrites them', async () => {
            const { app } = appWith({
                provider: {
                    script: (request) =>
                        request.evidence.map((item) => `[E:${item.id}]`).join(' '),
                },
            });
            const conversationId = await newConversation(app);
            const { events } = await ask(app, conversationId, 'How does authentication work?');
            const originalRun = events[0]!.data.snapshot.runId;
            const before = (await detail(conversationId)).messages.at(-1);

            // A failed newer run does not make the answer stale.
            await schema.pool.query(
                `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at, completed_at, error_summary)
                 VALUES ($1, 'failed-run', 'v', 'failed', now(), now(), 'boom')`,
                [repositoryId]
            );
            expect((await detail(conversationId)).messages.at(-1).stale).toBe(false);

            // Change session.ts and delete middleware.ts, then re-ingest successfully.
            const files = github.repositories.get('assistant')!;
            files.set('src/auth/session.ts', QA_FIXTURE['src/auth/session.ts']!.replace('return session;', 'return { ...session };'));
            files.delete('src/auth/middleware.ts');
            await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: 'assistant' });

            const after = (await detail(conversationId)).messages.at(-1);
            expect(after.stale).toBe(true);
            expect(after.analysisRunId).toBe(originalRun);
            const status = (path: string) => after.citations.filter((citation: { path: string }) => citation.path === path).map((citation: { currentStatus: string }) => citation.currentStatus);
            expect(status('src/auth/session.ts')).toContain('changed');
            expect(status('src/auth/password.ts')).toEqual(['unchanged', 'unchanged']);
            expect(status('src/auth/middleware.ts')).toEqual(['missing']);
            // The stored citations are untouched.
            expect(after.citations.map((citation: { citedText: string }) => citation.citedText)).toEqual(
                before.citations.map((citation: { citedText: string }) => citation.citedText)
            );
            expect(after.citations.every((citation: { verified: boolean }) => citation.verified)).toBe(true);

            files.set('src/auth/middleware.ts', QA_FIXTURE['src/auth/middleware.ts']!);
            files.set('src/auth/session.ts', QA_FIXTURE['src/auth/session.ts']!);
        });

        it('prunes only superseded, unreferenced successful runs', async () => {
            const runs = async () =>
                (await schema.pool.query("SELECT id FROM analysis_runs WHERE repository_id = $1 AND status = 'succeeded' ORDER BY completed_at", [repositoryId])).rows.map((row) => row.id as string);
            await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: 'assistant' });
            const all = await runs();
            const latest = all.at(-1)!;
            const referenced = new Set(
                (await schema.pool.query('SELECT DISTINCT analysis_run_id FROM messages WHERE analysis_run_id IS NOT NULL')).rows.map((row) => row.analysis_run_id as string)
            );
            const expectedPrunable = all.filter((id) => id !== latest && !referenced.has(id));
            expect(expectedPrunable.length).toBeGreaterThan(0);

            const dryRun = await pruneAnalysisRuns(schema.pool, { repositoryId });
            expect(dryRun.dryRun).toBe(true);
            expect(dryRun.candidates.map((candidate) => candidate.runId).sort()).toEqual([...expectedPrunable].sort());
            expect(await runs()).toEqual(all);

            const applied = await pruneAnalysisRuns(schema.pool, { repositoryId, dryRun: false });
            expect(applied.deleted.sort()).toEqual([...expectedPrunable].sort());
            const remaining = await runs();
            expect(remaining).toContain(latest);
            for (const id of referenced) expect(remaining).toContain(id);

            // A referenced run cannot be deleted even directly.
            const [cited] = [...referenced];
            await expect(schema.pool.query('DELETE FROM analysis_runs WHERE id = $1', [cited])).rejects.toMatchObject({ code: '23503' });

            // Citation text is still readable after pruning.
            const conversations = (await request(appWith().app).get(base())).body.conversations;
            for (const conversation of conversations) {
                for (const message of (await detail(conversation.id)).messages) {
                    for (const citation of message.citations) expect(citation.verified).toBe(true);
                }
            }
        });

        it('marks answers left streaming by a stopped process as failed', async () => {
            const conversationId = await newConversation();
            const latest = (await schema.pool.query("SELECT id FROM analysis_runs WHERE repository_id = $1 AND status = 'succeeded' ORDER BY completed_at DESC LIMIT 1", [repositoryId])).rows[0].id;
            await schema.pool.query(
                `INSERT INTO messages (conversation_id, role, content, analysis_run_id, status) VALUES ($1, 'assistant', 'partial', $2, 'streaming')`,
                [conversationId, latest]
            );
            expect(await recoverInterruptedAnswers(schema.pool)).toBe(1);
            expect((await detail(conversationId)).messages.at(-1)).toMatchObject({ status: 'failed', errorCode: 'interrupted' });
        });
    });
});

describe.skipIf(!TEST_DATABASE_URL)('migration 005 (PostgreSQL)', () => {
    it('applies on top of 001–004 without changing existing conversations or messages, and rolls back', async () => {
        const migrationSchema = await createTestSchema({ migrations: MIGRATIONS.filter((name) => name !== '005_assistant_conversations.sql') });
        try {
            const pool = migrationSchema.pool;
            const user = (await pool.query("INSERT INTO users (email) VALUES ('m@example.test') RETURNING id")).rows[0].id;
            const repo = (
                await pool.query(
                    `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url)
                     VALUES ($1, 1, 'a/b', 'main', 'public', 'https://github.com/a/b') RETURNING id`,
                    [user]
                )
            ).rows[0].id;
            const conversation = (await pool.query('INSERT INTO conversations (user_id, repository_id) VALUES ($1, $2) RETURNING id', [user, repo])).rows[0].id;
            await pool.query("INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'assistant', 'legacy answer')", [conversation]);

            await migrationSchema.applyMigration('005_assistant_conversations.sql');
            const legacy = (await pool.query('SELECT content, status, analysis_run_id FROM messages')).rows;
            expect(legacy).toEqual([{ content: 'legacy answer', status: 'complete', analysis_run_id: null }]);

            // New assistant rows must name their run; statuses are constrained.
            await expect(pool.query("INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'assistant', 'x')", [conversation])).rejects.toMatchObject({ code: '23514' });
            await expect(pool.query("INSERT INTO messages (conversation_id, role, content, status) VALUES ($1, 'user', 'x', 'bogus')", [conversation])).rejects.toMatchObject({ code: '23514' });

            await migrationSchema.applySqlFile('rollback/005_assistant_conversations.down.sql');
            const columns = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'messages'", [migrationSchema.schema])).rows.map((row) => row.column_name);
            expect(columns).not.toContain('analysis_run_id');
            expect((await pool.query('SELECT content FROM messages')).rows).toEqual([{ content: 'legacy answer' }]);
            await migrationSchema.applyMigration('005_assistant_conversations.sql');
        } finally {
            await migrationSchema.dispose();
        }
    });
});
