
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createShutdownHandler } from '../shutdown.js';
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from '../test-support/database.js';
import {
    claimNextJob,
    completeJob,
    enqueueIngestion,
    getJobForOwner,
    IngestionInProgressError,
    INTERRUPTED_JOB_MESSAGE,
    recoverInterruptedJobs,
} from './ingestion-jobs.js';
import { createIngestionRunner, type IngestFunction } from './ingestion-runner.js';

let schema: TestSchema;
let counter = 0;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quietLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

async function createUser(): Promise<string> {
    const result = await schema.pool.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [
        `user-${++counter}-${Date.now()}@example.test`,
    ]);
    return result.rows[0].id;
}

/** Inserts a repository and an analysis run, as ingestRepository's setup would. */
async function createRepositoryAndRun(
    db: Pick<Pool, 'query'>,
    ownerUserId: string,
    fullName: string,
    runStatus = 'running'
): Promise<{ repositoryId: string; analysisRunId: string }> {
    const repository = await db.query(
        `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url, indexing_status)
         VALUES ($1, $2, $3, 'main', 'public', 'https://github.com/' || $3, 'indexing') RETURNING id`,
        [ownerUserId, 900_000 + ++counter, fullName]
    );
    const run = await db.query(
        `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at, completed_at)
         VALUES ($1, 'commit', 'test', $2::analysis_status, now(), CASE WHEN $2::text = 'running' THEN NULL ELSE now() END) RETURNING id`,
        [repository.rows[0].id, runStatus]
    );
    return { repositoryId: repository.rows[0].id, analysisRunId: run.rows[0].id };
}

/** Finishes every queued or running job left by earlier tests, so each test sees only its own. */
async function clearActiveJobs() {
    await schema.pool.query(
        `UPDATE ingestion_jobs
         SET status = 'failed', error_summary = 'test cleanup', started_at = COALESCE(started_at, now()), completed_at = now()
         WHERE status IN ('queued', 'running')`
    );
}

async function jobRow(jobId: string) {
    const result = await schema.pool.query('SELECT * FROM ingestion_jobs WHERE id = $1', [jobId]);
    return result.rows[0];
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    while (!(await predicate())) {
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for condition');
        }
        await delay(10);
    }
}

/** A deferred gate the test opens to let a fake ingestion finish. */
function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
}

/**
 * Fake ingestion: creates the repository and run like the real setup step,
 * reports progress, optionally waits on a gate, then succeeds or fails.
 */
function fakeIngest(options: { wait?: Promise<void>; failWith?: Error; onStart?: () => void } = {}): IngestFunction {
    return async (pool, input, { onProgress }) => {
        options.onStart?.();
        onProgress({ phase: 'fetching_repository' });
        const ids = await createRepositoryAndRun(pool, input.ownerUserId, `${input.owner}/${input.repo}`);
        onProgress({ phase: 'run_created', ...ids });

        if (options.failWith) {
            throw options.failWith;
        }

        for (let index = 0; index <= 3; index++) {
            onProgress({ phase: 'processing_files', processed: index, total: 3, downloaded: index });
        }

        await options.wait;
        onProgress({ phase: 'persisting' });
        // Database work after the wait, as real ingestion would do.
        await pool.query('SELECT 1');
        onProgress({ phase: 'resolving_dependencies' });
        return ids;
    };
}

/**
 * A pool wrapper that records — and rejects — any query or connection
 * attempted after `end()`. `end()` does not close the shared test pool.
 */
function trackPool(real: Pool) {
    const state = { ended: false, usedAfterEnd: [] as string[] };
    const pool = {
        query: (...args: Parameters<Pool['query']>) => {
            if (state.ended) {
                state.usedAfterEnd.push(String(args[0]).trim().slice(0, 60));
                return Promise.reject(new Error('Cannot use a pool after calling end on the pool'));
            }
            return (real.query as (...a: unknown[]) => Promise<unknown>)(...args);
        },
        connect: () => {
            if (state.ended) {
                state.usedAfterEnd.push('connect');
                return Promise.reject(new Error('Cannot use a pool after calling end on the pool'));
            }
            return real.connect();
        },
        end: async () => {
            state.ended = true;
        },
    } as unknown as Pool;

    return { pool, state };
}

describe.skipIf(!TEST_DATABASE_URL)('ingestion jobs (PostgreSQL)', () => {
    beforeAll(async () => {
        schema = await createTestSchema();
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    describe('job store', () => {
        it('queues a job and rejects a duplicate active request, case-insensitively, with the existing id', async () => {
            const owner = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'Octo', repo: 'Repo' });

            expect(job).toMatchObject({ status: 'queued', githubOwner: 'Octo', githubRepo: 'Repo', repositoryId: null });

            const duplicate = enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'octo', repo: 'REPO' });
            await expect(duplicate).rejects.toBeInstanceOf(IngestionInProgressError);
            await expect(duplicate).rejects.toMatchObject({ jobId: job.id });

            // Another owner may queue the same repository.
            const other = await createUser();
            await enqueueIngestion(schema.pool, { ownerUserId: other, owner: 'octo', repo: 'repo' });
        });

        it('allows a new job once the previous one has finished', async () => {
            const owner = await createUser();
            const first = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'a', repo: 'finished' });
            await schema.pool.query(
                "UPDATE ingestion_jobs SET status = 'succeeded', started_at = now(), completed_at = now() WHERE id = $1",
                [first.id]
            );

            const second = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'a', repo: 'finished' });
            expect(second.id).not.toBe(first.id);
        });

        it('only returns a job to its owner', async () => {
            const owner = await createUser();
            const stranger = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'o', repo: 'private' });

            expect(await getJobForOwner(schema.pool, job.id, owner)).toMatchObject({ id: job.id });
            expect(await getJobForOwner(schema.pool, job.id, stranger)).toBeNull();
        });

        it('claims each queued job exactly once, oldest first, even when claims race', async () => {
            await clearActiveJobs();

            const owner = await createUser();
            const queued = [];
            for (let index = 0; index < 5; index++) {
                queued.push(await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'race', repo: `r${index}` }));
            }

            const claims = await Promise.all(Array.from({ length: 8 }, () => claimNextJob(schema.pool)));
            const claimedIds = claims.filter((job) => job !== null).map((job) => job!.id);

            expect(claimedIds.sort()).toEqual(queued.map((job) => job.id).sort());
            expect(claims.every((job) => job === null || job.status === 'running')).toBe(true);
        });

        it('only completes a job that is still running', async () => {
            const owner = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'o', repo: 'not-running' });
            const state = { phase: null, progress: {}, repositoryId: null, analysisRunId: null };

            expect(await completeJob(schema.pool, job.id, state)).toBe(false);
            expect((await jobRow(job.id)).status).toBe('queued');
        });
    });

    describe('runner', () => {

        it('runs a queued job, links its repository and run, and records final progress', async () => {
            await clearActiveJobs();
            const owner = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'ok', repo: 'one' });
            const runner = createIngestionRunner({ pool: schema.pool, ingest: fakeIngest(), pollIntervalMs: 10, log: quietLog() });

            runner.start();
            await waitFor(async () => (await jobRow(job.id)).status === 'succeeded');
            expect(await runner.stop()).toEqual({ outcome: 'idle', activeJobId: null });

            const row = await jobRow(job.id);
            expect(row).toMatchObject({
                status: 'succeeded',
                phase: 'resolving_dependencies',
                progress: { processed: 3, total: 3, downloaded: 3 },
                error_summary: null,
            });
            expect(row.repository_id).not.toBeNull();
            expect(row.analysis_run_id).not.toBeNull();
            expect(row.started_at).not.toBeNull();
            expect(row.completed_at).not.toBeNull();
        });

        it('runs jobs one at a time, oldest first', async () => {
            await clearActiveJobs();
            const owner = await createUser();
            const order: string[] = [];
            let running = 0;
            let maxRunning = 0;
            const base = fakeIngest();
            const ingest: IngestFunction = async (pool, input, options) => {
                running++;
                maxRunning = Math.max(maxRunning, running);
                order.push(input.repo);
                await delay(20);
                try {
                    return await base(pool, input, options);
                } finally {
                    running--;
                }
            };
            const jobs = [
                await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'serial', repo: 'first' }),
                await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'serial', repo: 'second' }),
                await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'serial', repo: 'third' }),
            ];
            const runner = createIngestionRunner({ pool: schema.pool, ingest, pollIntervalMs: 10, log: quietLog() });

            runner.start();
            await waitFor(async () => (await jobRow(jobs[2]!.id)).status === 'succeeded');
            await runner.stop();

            expect(maxRunning).toBe(1);
            expect(order).toEqual(['first', 'second', 'third']);
        });

        it('starts a queued job immediately on wake()', async () => {
            await clearActiveJobs();
            const owner = await createUser();
            const runner = createIngestionRunner({ pool: schema.pool, ingest: fakeIngest(), pollIntervalMs: 60_000, log: quietLog() });

            runner.start();
            await delay(30);
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'wake', repo: 'up' });
            runner.wake();

            await waitFor(async () => (await jobRow(job.id)).status === 'succeeded', 2_000);
            await runner.stop();
        });

        it('does not lose a wake() that arrives while an empty claim is in flight', async () => {
            await clearActiveJobs();
            const owner = await createUser();
            const claimDone = gate();
            const claimHeld = gate();
            let held = false;
            const pool = {
                query: async (...args: unknown[]) => {
                    const result = await (schema.pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
                    if (!held && String(args[0]).includes('FOR UPDATE SKIP LOCKED')) {
                        // The first claim has already found nothing; hold its result.
                        held = true;
                        claimDone.open();
                        await claimHeld.opened;
                    }
                    return result;
                },
                connect: schema.pool.connect.bind(schema.pool),
            } as unknown as Pool;
            const runner = createIngestionRunner({ pool, ingest: fakeIngest(), pollIntervalMs: 60_000, log: quietLog() });

            runner.start();
            await claimDone.opened;
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'wake', repo: 'race' });
            runner.wake();
            claimHeld.open();

            await waitFor(async () => (await jobRow(job.id)).status === 'succeeded', 2_000);
            await runner.stop();
        });

        it('stops promptly when stop() arrives while an empty claim is in flight', async () => {
            await clearActiveJobs();
            const claimDone = gate();
            const claimHeld = gate();
            let held = false;
            const pool = {
                query: async (...args: unknown[]) => {
                    const result = await (schema.pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
                    if (!held && String(args[0]).includes('FOR UPDATE SKIP LOCKED')) {
                        held = true;
                        claimDone.open();
                        await claimHeld.opened;
                    }
                    return result;
                },
                connect: schema.pool.connect.bind(schema.pool),
            } as unknown as Pool;
            const runner = createIngestionRunner({ pool, ingest: fakeIngest(), pollIntervalMs: 60_000, log: quietLog() });

            runner.start();
            await claimDone.opened;
            const stopped = runner.stop({ timeoutMs: 10_000 });
            claimHeld.open();

            const started = Date.now();
            expect(await stopped).toEqual({ outcome: 'idle', activeJobId: null });
            expect(Date.now() - started).toBeLessThan(1_000);
        });

        it('retries a failed final status write instead of leaving the job running', async () => {
            await clearActiveJobs();
            const owner = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'final', repo: 'retry' });
            let failuresLeft = 2;
            const pool = {
                query: async (...args: unknown[]) => {
                    if (failuresLeft > 0 && String(args[0]).includes("SET status = 'succeeded'")) {
                        failuresLeft--;
                        throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
                    }
                    return (schema.pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
                },
                connect: schema.pool.connect.bind(schema.pool),
            } as unknown as Pool;
            const log = quietLog();
            const runner = createIngestionRunner({ pool, ingest: fakeIngest(), pollIntervalMs: 10, finalStatusRetryDelaysMs: [5, 5], log });

            runner.start();
            await waitFor(async () => (await jobRow(job.id)).status === 'succeeded');
            await runner.stop();

            expect(failuresLeft).toBe(0);
            expect(log.warn).toHaveBeenCalledTimes(2);
            expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(job.id), 'Error [ECONNRESET]: connection reset');
            expect(log.error).not.toHaveBeenCalled();
        });

        it('gives up after the last retry and leaves the job for restart recovery', async () => {
            await clearActiveJobs();
            const owner = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'final', repo: 'never' });
            const pool = {
                query: async (...args: unknown[]) => {
                    if (String(args[0]).includes("SET status = 'succeeded'")) throw new Error('database unavailable');
                    return (schema.pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
                },
                connect: schema.pool.connect.bind(schema.pool),
            } as unknown as Pool;
            const log = quietLog();
            const runner = createIngestionRunner({ pool, ingest: fakeIngest(), pollIntervalMs: 10, finalStatusRetryDelaysMs: [5], log });

            runner.start();
            await waitFor(async () => log.error.mock.calls.length > 0);
            await runner.stop();

            expect(log.error).toHaveBeenCalledWith(
                expect.stringContaining(`ingestion job ${job.id} after 2 attempts`),
                'Error: database unavailable'
            );
            expect((await jobRow(job.id)).status).toBe('running');
            const { recoverInterruptedJobs } = await import('./ingestion-jobs.js');
            const recovered = await recoverInterruptedJobs(schema.pool);
            expect(recovered.jobs).toContain(job.id);
            expect((await jobRow(job.id)).status).toBe('failed');
        });

        it('keeps the run id when ingestion throws right after run_created, even with slow progress writes', async () => {
            await clearActiveJobs();
            const owner = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'fail', repo: 'early' });
            const runner = createIngestionRunner({
                pool: schema.pool,
                ingest: fakeIngest({ failWith: new Error('GitHub rate limit exceeded') }),
                pollIntervalMs: 10,
                writeProgress: async (pool, jobId, state) => {
                    await delay(150);
                    const { recordJobProgress } = await import('./ingestion-jobs.js');
                    await recordJobProgress(pool, jobId, state);
                },
                log: quietLog(),
            });

            runner.start();
            await waitFor(async () => (await jobRow(job.id)).status === 'failed');
            await runner.stop();

            const row = await jobRow(job.id);
            expect(row.error_summary).toBe('GitHub rate limit exceeded');
            expect(row.analysis_run_id).not.toBeNull();
            expect(row.repository_id).not.toBeNull();
            expect(row.phase).toBe('run_created');
        });

        it('logs progress-write failures and still records the correct final status', async () => {
            await clearActiveJobs();
            const owner = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'writes', repo: 'fail' });
            const log = quietLog();
            const runner = createIngestionRunner({
                pool: schema.pool,
                ingest: fakeIngest(),
                pollIntervalMs: 10,
                writeProgress: async () => {
                    throw new Error('progress table locked');
                },
                log,
            });

            runner.start();
            await waitFor(async () => (await jobRow(job.id)).status === 'succeeded');
            await runner.stop();

            const row = await jobRow(job.id);
            expect(row.analysis_run_id).not.toBeNull();
            expect(row.progress.writeFailures).toBeGreaterThan(0);
            expect(row.progress).toMatchObject({ processed: 3, total: 3, downloaded: 3 });
            expect(log.error).toHaveBeenCalledWith(
                expect.stringContaining(`Failed to record ingestion progress for job ${job.id}`),
                'Error: progress table locked'
            );
        });
    });

    describe('restart recovery', () => {
        it('fails every running job, its unfinished runs, and indexing repositories, and nothing else', async () => {
            await clearActiveJobs();
            const owner = await createUser();

            // Job A: running, with its run recorded.
            const jobA = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'rec', repo: 'linked' });
            await schema.pool.query("UPDATE ingestion_jobs SET status = 'running', started_at = now() - interval '1 minute' WHERE id = $1", [jobA.id]);
            const previous = await createRepositoryAndRun(schema.pool, owner, 'rec/linked', 'succeeded');
            const fileId = (
                await schema.pool.query(
                    "INSERT INTO repository_files (repository_id, path, content_sha256) VALUES ($1, 'a.ts', 'h') RETURNING id",
                    [previous.repositoryId]
                )
            ).rows[0].id;
            await schema.pool.query(
                "INSERT INTO symbols (repository_file_id, analysis_run_id, qualified_name, kind, start_line, end_line) VALUES ($1, $2, 'keep', 'function', 1, 1)",
                [fileId, previous.analysisRunId]
            );
            const runA = (
                await schema.pool.query(
                    "INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at) VALUES ($1, 'c2', 'test', 'running', now()) RETURNING id",
                    [previous.repositoryId]
                )
            ).rows[0].id;
            await schema.pool.query('UPDATE ingestion_jobs SET analysis_run_id = $2, repository_id = $3 WHERE id = $1', [
                jobA.id,
                runA,
                previous.repositoryId,
            ]);

            // Job B: running, crashed before its run id was recorded (found by owner/name).
            const jobB = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'REC', repo: 'Unlinked' });
            await schema.pool.query("UPDATE ingestion_jobs SET status = 'running', started_at = now() - interval '1 second' WHERE id = $1", [jobB.id]);
            const unlinked = await createRepositoryAndRun(schema.pool, owner, 'rec/unlinked');

            // Job C: queued. Unrelated: a running run with no job.
            const jobC = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'rec', repo: 'queued' });
            const unrelated = await createRepositoryAndRun(schema.pool, owner, 'rec/unrelated');

            const report = await recoverInterruptedJobs(schema.pool);

            expect(report.jobs.sort()).toEqual([jobA.id, jobB.id].sort());
            expect(report.analysisRuns.sort()).toEqual([runA, unlinked.analysisRunId].sort());
            expect(report.repositories.sort()).toEqual([previous.repositoryId, unlinked.repositoryId].sort());

            for (const id of [jobA.id, jobB.id]) {
                expect(await jobRow(id)).toMatchObject({ status: 'failed', error_summary: INTERRUPTED_JOB_MESSAGE });
            }
            expect((await jobRow(jobC.id)).status).toBe('queued');

            const runs = await schema.pool.query('SELECT id, status, error_summary FROM analysis_runs WHERE id = ANY($1)', [
                [runA, unlinked.analysisRunId, previous.analysisRunId, unrelated.analysisRunId],
            ]);
            const statusOf = (id: string) => runs.rows.find((row) => row.id === id)?.status;
            expect(statusOf(runA)).toBe('failed');
            expect(statusOf(unlinked.analysisRunId)).toBe('failed');
            expect(statusOf(previous.analysisRunId)).toBe('succeeded');
            expect(statusOf(unrelated.analysisRunId)).toBe('running');

            // The previous successful snapshot is intact.
            const kept = await schema.pool.query('SELECT qualified_name FROM symbols WHERE analysis_run_id = $1', [
                previous.analysisRunId,
            ]);
            expect(kept.rows).toEqual([{ qualified_name: 'keep' }]);

            const repositories = await schema.pool.query('SELECT id, indexing_status FROM repositories WHERE id = ANY($1)', [
                [previous.repositoryId, unlinked.repositoryId, unrelated.repositoryId],
            ]);
            const indexing = (id: string) => repositories.rows.find((row) => row.id === id)?.indexing_status;
            expect(indexing(previous.repositoryId)).toBe('failed');
            expect(indexing(unlinked.repositoryId)).toBe('failed');
            expect(indexing(unrelated.repositoryId)).toBe('indexing');

            // Idempotent.
            expect(await recoverInterruptedJobs(schema.pool)).toEqual({ jobs: [], analysisRuns: [], repositories: [] });
        });
    });

    describe('shutdown', () => {
        async function startRunnerWithJob(ingest: IngestFunction, pool: Pool) {
            await clearActiveJobs();
            const owner = await createUser();
            const job = await enqueueIngestion(schema.pool, { ownerUserId: owner, owner: 'shutdown', repo: `r${++counter}` });
            const runner = createIngestionRunner({ pool, ingest, pollIntervalMs: 10, log: quietLog() });
            runner.start();
            await waitFor(async () => (await jobRow(job.id)).status === 'running');
            return { job, runner };
        }

        it('lets an active job finish during graceful shutdown, then closes the pool', async () => {
            const tracked = trackPool(schema.pool);
            const finish = gate();
            const { job, runner } = await startRunnerWithJob(fakeIngest({ wait: finish.opened }), tracked.pool);
            const exit = vi.fn();
            const shutdown = createShutdownHandler({
                closeServer: async () => undefined,
                runner,
                closePool: () => tracked.pool.end(),
                exit,
                timeoutMs: 5_000,
                log: quietLog(),
            });

            const done = shutdown('SIGTERM');
            await delay(50);
            expect(tracked.state.ended).toBe(false);
            finish.open();
            await done;

            expect(exit).toHaveBeenCalledWith(0);
            expect(tracked.state.ended).toBe(true);
            expect(tracked.state.usedAfterEnd).toEqual([]);
            expect((await jobRow(job.id)).status).toBe('succeeded');
        });

        it('exits without closing the pool when the active job outlasts the timeout, leaving it recoverable', async () => {
            const tracked = trackPool(schema.pool);
            const finish = gate();
            const { job, runner } = await startRunnerWithJob(fakeIngest({ wait: finish.opened }), tracked.pool);
            const exit = vi.fn();
            const log = quietLog();
            const shutdown = createShutdownHandler({
                closeServer: async () => undefined,
                runner,
                closePool: () => tracked.pool.end(),
                exit,
                timeoutMs: 100,
                log,
            });

            await shutdown('SIGTERM');

            expect(exit).toHaveBeenCalledWith(1);
            expect(tracked.state.ended).toBe(false);
            expect(log.error).toHaveBeenCalledWith(expect.stringContaining(job.id));
            // The ingestion was not cancelled: the job is still running, so it is recoverable.
            expect((await jobRow(job.id)).status).toBe('running');

            // What the next process start does:
            await recoverInterruptedJobs(schema.pool);
            expect(await jobRow(job.id)).toMatchObject({ status: 'failed', error_summary: INTERRUPTED_JOB_MESSAGE });

            // In a test the worker survives; it finishes against the still-open pool,
            // and its final write cannot overwrite the recovered status.
            finish.open();
            await runner.stop({ timeoutMs: 5_000 });
            expect(tracked.state.usedAfterEnd).toEqual([]);
            expect((await jobRow(job.id)).status).toBe('failed');
        });

        it('closes the pool immediately when the runner is idle', async () => {
            const tracked = trackPool(schema.pool);
            const runner = createIngestionRunner({ pool: tracked.pool, ingest: fakeIngest(), pollIntervalMs: 10, log: quietLog() });
            await clearActiveJobs();
            runner.start();
            await delay(30);
            const exit = vi.fn();

            await createShutdownHandler({
                closeServer: async () => undefined,
                runner,
                closePool: () => tracked.pool.end(),
                exit,
                timeoutMs: 1_000,
                log: quietLog(),
            })('SIGINT');

            expect(exit).toHaveBeenCalledWith(0);
            expect(tracked.state.ended).toBe(true);
            await delay(50);
            expect(tracked.state.usedAfterEnd).toEqual([]);
        });

        it('forces exit on a second signal without closing the pool', async () => {
            const tracked = trackPool(schema.pool);
            const finish = gate();
            const { runner } = await startRunnerWithJob(fakeIngest({ wait: finish.opened }), tracked.pool);
            const exit = vi.fn();
            const shutdown = createShutdownHandler({
                closeServer: async () => undefined,
                runner,
                closePool: () => tracked.pool.end(),
                exit,
                timeoutMs: 5_000,
                log: quietLog(),
            });

            const first = shutdown('SIGTERM');
            await shutdown('SIGINT');

            expect(exit).toHaveBeenCalledWith(1);
            expect(tracked.state.ended).toBe(false);

            finish.open();
            await first;
            expect(tracked.state.usedAfterEnd).toEqual([]);
        });

        it('does not close the pool while HTTP requests are still in flight', async () => {
            const tracked = trackPool(schema.pool);
            const runner = createIngestionRunner({ pool: tracked.pool, ingest: fakeIngest(), pollIntervalMs: 10, log: quietLog() });
            const exit = vi.fn();

            await createShutdownHandler({
                closeServer: () => new Promise(() => undefined),
                runner,
                closePool: () => tracked.pool.end(),
                exit,
                timeoutMs: 50,
                log: quietLog(),
            })('SIGTERM');

            expect(exit).toHaveBeenCalledWith(1);
            expect(tracked.state.ended).toBe(false);
        });
    });
});
