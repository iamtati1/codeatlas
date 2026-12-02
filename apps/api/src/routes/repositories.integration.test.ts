
import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from '../test-support/database.js';

/** In-memory GitHub for the end-to-end test. */
const github = vi.hoisted(() => ({ repositories: new Map<string, Record<string, string>>() }));

vi.mock('../services/github.js', () => {
    const blobSha = (content: string) => createHash('sha1').update(content).digest('hex');
    const files = (repo: string) => {
        const found = github.repositories.get(repo);
        if (!found) {
            throw new Error(`Not Found: ${repo}`);
        }
        return found;
    };

    return {
        getPublicRepository: async (owner: string, repo: string) => ({
            githubRepositoryId: 7_000 + [...github.repositories.keys()].indexOf(repo),
            owner,
            name: repo,
            fullName: `${owner}/${repo}`,
            description: 'fixture',
            defaultBranch: 'main',
            visibility: 'public',
            htmlUrl: `https://github.com/${owner}/${repo}`,
        }),
        getRepositoryFileTree: async (_owner: string, repo: string) => ({
            files: Object.entries(files(repo)).map(([path, content]) => ({
                path,
                sha: blobSha(content),
                size: Buffer.byteLength(content),
            })),
            truncated: false,
            commitSha: 'commit-e2e',
        }),
        getGitHubBlobContent: async (_owner: string, repo: string, sha: string) => {
            const content = Object.values(files(repo)).find((value) => blobSha(value) === sha);
            if (content === undefined) {
                throw new Error(`Unknown blob ${sha}`);
            }
            return Buffer.from(content, 'utf8');
        },
    };
});

const { createApp } = await import('../app.js');
const { createIngestionRunner } = await import('../services/ingestion-runner.js');

let schema: TestSchema;
let counter = 0;

const quietLog = { error: vi.fn() };
const newEmail = () => `user-${++counter}-${Date.now()}@example.test`;

function appFor(email: string | null, onIngestionQueued = vi.fn()) {
    return {
        app: createApp({ pool: schema.pool, identity: email ? { email } : null, onIngestionQueued, log: quietLog }),
        onIngestionQueued,
    };
}

async function userId(email: string) {
    const result = await schema.pool.query('SELECT id FROM users WHERE email = $1', [email]);
    return result.rows[0].id as string;
}

async function seedRepository(ownerEmail: string, fullName: string) {
    const ownerId = await userId(ownerEmail);
    const repository = await schema.pool.query(
        `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url)
         VALUES ($1, $2, $3, 'main', 'public', 'https://github.com/' || $3) RETURNING id`,
        [ownerId, 500_000 + ++counter, fullName]
    );
    const repositoryId = repository.rows[0].id as string;
    await schema.pool.query(
        `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at, completed_at, created_at)
         VALUES ($1, 'old', 'v', 'succeeded', now(), now(), now() - interval '1 hour'),
                ($1, 'new', 'v', 'failed', now(), now(), now())`,
        [repositoryId]
    );
    return repositoryId;
}

describe.skipIf(!TEST_DATABASE_URL)('repository and ingestion routes (PostgreSQL)', () => {
    beforeAll(async () => {
        schema = await createTestSchema();
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    it('returns 401 on every protected route without an identity', async () => {
        const { app } = appFor(null);

        for (const [method, path] of [
            ['get', '/api/v1/repositories'],
            ['post', '/api/v1/repositories/ingestions'],
            ['get', '/api/v1/ingestions'],
            ['get', '/api/v1/ingestions/00000000-0000-0000-0000-000000000000'],
        ] as const) {
            const response = await request(app)[method](path).send({ owner: 'a', repo: 'b' });
            expect(response.status, `${method} ${path}`).toBe(401);
            expect(response.body.error.code).toBe('unauthenticated');
        }

        // Public routes are unaffected.
        expect((await request(app).get('/api/health')).status).toBe(200);
    });

    it('validates ingestion requests', async () => {
        const { app, onIngestionQueued } = appFor(newEmail());
        const post = (body: unknown) => request(app).post('/api/v1/repositories/ingestions').send(body as object);

        for (const body of [
            {},
            { owner: 'octocat' },
            { owner: '-bad', repo: 'ok' },
            { owner: 'ok', repo: '..' },
            { owner: 'ok', repo: 'has space' },
            { owner: 'ok', repo: 'x'.repeat(101) },
            { owner: 'ok', repo: 'ok', extra: true },
        ]) {
            const response = await post(body);
            expect(response.status, JSON.stringify(body)).toBe(400);
            expect(response.body.error.code).toBe('invalid_request');
        }

        const malformed = await request(app)
            .post('/api/v1/repositories/ingestions')
            .set('Content-Type', 'application/json')
            .send('{"owner":');
        expect(malformed.status).toBe(400);
        expect(malformed.body.error.code).toBe('invalid_json');
        expect(onIngestionQueued).not.toHaveBeenCalled();
    });

    it('queues an ingestion, rejects a duplicate with the existing job id, and wakes the runner once', async () => {
        const { app, onIngestionQueued } = appFor(newEmail());

        const created = await request(app).post('/api/v1/repositories/ingestions').send({ owner: 'Octo', repo: 'Hello.World' });
        expect(created.status).toBe(202);
        expect(created.body.job).toMatchObject({
            status: 'queued',
            owner: 'Octo',
            repo: 'Hello.World',
            repositoryId: null,
            analysisRunId: null,
        });
        expect(created.body.job).not.toHaveProperty('ownerUserId');

        const duplicate = await request(app).post('/api/v1/repositories/ingestions').send({ owner: 'octo', repo: 'hello.world' });
        expect(duplicate.status).toBe(409);
        expect(duplicate.body.error).toMatchObject({
            code: 'ingestion_in_progress',
            details: { jobId: created.body.job.id },
        });
        expect(onIngestionQueued).toHaveBeenCalledTimes(1);

        const fetched = await request(app).get(`/api/v1/ingestions/${created.body.job.id}`);
        expect(fetched.status).toBe(200);
        expect(fetched.body.job.id).toBe(created.body.job.id);

        const listed = await request(app).get('/api/v1/ingestions?limit=5');
        expect(listed.body.jobs.map((job: { id: string }) => job.id)).toContain(created.body.job.id);
        expect((await request(app).get('/api/v1/ingestions?limit=500')).status).toBe(400);
    });

    it("never exposes another user's jobs or repositories", async () => {
        const ownerEmail = newEmail();
        const owner = appFor(ownerEmail);
        const stranger = appFor(newEmail());

        const job = await request(owner.app).post('/api/v1/repositories/ingestions').send({ owner: 'mine', repo: 'secret' });
        const repositoryId = await seedRepository(ownerEmail, 'mine/visible');

        expect((await request(stranger.app).get(`/api/v1/ingestions/${job.body.job.id}`)).status).toBe(404);
        expect((await request(stranger.app).get(`/api/v1/repositories/${repositoryId}`)).status).toBe(404);
        expect((await request(stranger.app).post(`/api/v1/repositories/${repositoryId}/ingestions`)).status).toBe(404);
        expect((await request(stranger.app).get('/api/v1/repositories')).body.repositories).toEqual([]);
        expect((await request(stranger.app).get('/api/v1/ingestions')).body.jobs).toEqual([]);

        // Malformed ids are simply not found.
        expect((await request(owner.app).get('/api/v1/repositories/not-a-uuid')).body.error.code).toBe('repository_not_found');
        expect((await request(owner.app).get('/api/v1/ingestions/not-a-uuid')).status).toBe(404);
    });

    it('reports the same latest successful run the explorer serves when runs overlapped', async () => {
        const email = newEmail();
        const { app } = appFor(email);
        await request(app).get('/api/v1/repositories');
        const repositoryId = await seedRepository(email, 'acme/overlap');
        // Created earlier but completed later: the explorer's snapshot.
        await schema.pool.query(
            `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at, completed_at, created_at)
             VALUES ($1, 'created-first', 'v', 'succeeded', now(), now() + interval '2 minutes', now() - interval '30 minutes'),
                    ($1, 'created-second', 'v', 'succeeded', now(), now() + interval '1 minute', now() - interval '20 minutes')`,
            [repositoryId]
        );

        const summary = await request(app).get(`/api/v1/repositories/${repositoryId}`);
        expect(summary.body.latestSucceededRun.commitSha).toBe('created-first');
        // The newest attempt overall is still the most recently created run.
        expect(summary.body.latestRun.commitSha).toBe('new');

        const explorer = await request(app).get(`/api/v1/repositories/${repositoryId}/tree`);
        expect(explorer.status).toBe(200);
        expect(explorer.body.snapshot.commitSha).toBe('created-first');
        expect(explorer.body.snapshot.runId).toBe(summary.body.latestSucceededRun.id);
    });

    it('lists repositories with their latest runs and active job, and re-ingests by repository id', async () => {
        const email = newEmail();
        const { app } = appFor(email);
        // The development user row is created on its first request.
        expect((await request(app).get('/api/v1/repositories')).body.repositories).toEqual([]);
        const repositoryId = await seedRepository(email, 'acme/widgets');

        const listed = await request(app).get('/api/v1/repositories');
        expect(listed.status).toBe(200);
        expect(listed.body.repositories).toEqual([
            expect.objectContaining({
                id: repositoryId,
                fullName: 'acme/widgets',
                latestRun: expect.objectContaining({ status: 'failed', commitSha: 'new' }),
                latestSucceededRun: expect.objectContaining({ status: 'succeeded', commitSha: 'old' }),
                activeJob: null,
            }),
        ]);

        const reingest = await request(app).post(`/api/v1/repositories/${repositoryId}/ingestions`);
        expect(reingest.status).toBe(202);
        expect(reingest.body.job).toMatchObject({ owner: 'acme', repo: 'widgets', repositoryId, status: 'queued' });

        expect((await request(app).post(`/api/v1/repositories/${repositoryId}/ingestions`)).status).toBe(409);
        // A first-time request by name collides with the same active job.
        expect((await request(app).post('/api/v1/repositories/ingestions').send({ owner: 'ACME', repo: 'Widgets' })).status).toBe(409);

        const detail = await request(app).get(`/api/v1/repositories/${repositoryId}`);
        expect(detail.body.activeJob).toMatchObject({ id: reingest.body.job.id, status: 'queued' });
    });

    it('ingests a repository end to end through the API and the runner', async () => {
        github.repositories.set('e2e-app', {
            'src/index.ts': "import { helper } from './helper';\nexport const value = helper();\n",
            'src/helper.ts': 'export function helper(): number {\n    return 1;\n}\n',
        });
        const email = newEmail();
        const runner = createIngestionRunner({ pool: schema.pool, pollIntervalMs: 60_000, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
        const { app } = appFor(email, vi.fn(() => runner.wake()));
        runner.start();

        try {
            const queued = await request(app).post('/api/v1/repositories/ingestions').send({ owner: 'codeatlas', repo: 'e2e-app' });
            expect(queued.status).toBe(202);

            let job = queued.body.job;
            const deadline = Date.now() + 10_000;
            while (job.status === 'queued' || job.status === 'running') {
                if (Date.now() > deadline) {
                    throw new Error(`Job did not finish: ${JSON.stringify(job)}`);
                }
                await new Promise((resolve) => setTimeout(resolve, 25));
                job = (await request(app).get(`/api/v1/ingestions/${job.id}`)).body.job;
            }

            expect(job).toMatchObject({
                status: 'succeeded',
                phase: 'resolving_dependencies',
                progress: { processed: 2, total: 2, downloaded: 2 },
                errorSummary: null,
            });

            const repository = (await request(app).get(`/api/v1/repositories/${job.repositoryId}`)).body;
            expect(repository).toMatchObject({
                fullName: 'codeatlas/e2e-app',
                indexingStatus: 'ready',
                activeJob: null,
                latestSucceededRun: { id: job.analysisRunId, status: 'succeeded', commitSha: 'commit-e2e' },
            });

            const symbols = await schema.pool.query(
                'SELECT qualified_name FROM symbols WHERE analysis_run_id = $1 ORDER BY qualified_name',
                [job.analysisRunId]
            );
            expect(symbols.rows.map((row) => row.qualified_name)).toEqual(['helper', 'value']);
            const edges = await schema.pool.query('SELECT count(*)::int AS n FROM dependency_edges WHERE analysis_run_id = $1', [
                job.analysisRunId,
            ]);
            expect(edges.rows[0].n).toBe(1);
        } finally {
            await runner.stop({ timeoutMs: 5_000 });
        }
    });

    it('records a failed ingestion with its error', async () => {
        const email = newEmail();
        const runner = createIngestionRunner({ pool: schema.pool, pollIntervalMs: 60_000, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
        const { app } = appFor(email, vi.fn(() => runner.wake()));
        runner.start();

        try {
            const queued = await request(app).post('/api/v1/repositories/ingestions').send({ owner: 'codeatlas', repo: 'does-not-exist' });

            let job = queued.body.job;
            const deadline = Date.now() + 10_000;
            while (job.status === 'queued' || job.status === 'running') {
                if (Date.now() > deadline) {
                    throw new Error('Job did not finish');
                }
                await new Promise((resolve) => setTimeout(resolve, 25));
                job = (await request(app).get(`/api/v1/ingestions/${job.id}`)).body.job;
            }

            expect(job).toMatchObject({ status: 'failed', errorSummary: 'Not Found: does-not-exist', repositoryId: null });
        } finally {
            await runner.stop({ timeoutMs: 5_000 });
        }
    });
});
