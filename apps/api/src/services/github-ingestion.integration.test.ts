import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from '../test-support/database.js';

/**
 * GitHub waits during ingestion (rate-limit retries, slow downloads) must not
 * hold database connections, and a shutdown that gives up on the active job
 * must cancel its GitHub work.
 */
const gate = vi.hoisted(() => ({
    onBlob: null as null | ((signal?: AbortSignal) => Promise<void>),
}));

vi.mock('./github.js', () => {
    const files = new Map([
        ['a.ts', 'export const a = 1;\n'],
        ['b.ts', "import { a } from './a';\nexport const b = a;\n"],
    ]);
    const sha = (content: string) => createHash('sha1').update(content).digest('hex');
    return {
        getPublicRepository: async (owner: string, repo: string) => ({
            githubRepositoryId: repo === 'waits' ? 42_424 : 42_425,
            owner,
            name: repo,
            fullName: `${owner}/${repo}`,
            description: null,
            defaultBranch: 'main',
            visibility: 'public',
            htmlUrl: `https://github.com/${owner}/${repo}`,
        }),
        getRepositoryFileTree: async () => ({
            files: [...files].map(([path, content]) => ({ path, sha: sha(content), size: Buffer.byteLength(content) })),
            truncated: false,
            commitSha: `commit-${Math.random()}`,
        }),
        getGitHubBlobContent: async (_owner: string, _repo: string, blobSha: string, options?: { signal?: AbortSignal }) => {
            await gate.onBlob?.(options?.signal);
            const content = [...files.values()].find((value) => sha(value) === blobSha)!;
            return Buffer.from(content);
        },
    };
});

const { ingestRepository } = await import('./repository-ingestion.js');
const { enqueueIngestion } = await import('./ingestion-jobs.js');
const { createIngestionRunner } = await import('./ingestion-runner.js');

let schema: TestSchema;
let ownerId: string;

const checkedOut = () => schema.pool.totalCount - schema.pool.idleCount;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(!TEST_DATABASE_URL)('GitHub waits during ingestion (PostgreSQL)', () => {
    beforeAll(async () => {
        schema = await createTestSchema();
        ownerId = (await schema.pool.query("INSERT INTO users (email) VALUES ('waits@example.test') RETURNING id")).rows[0].id;
    });

    afterAll(async () => {
        gate.onBlob = null;
        await schema?.dispose();
    });

    it('holds no database connection while waiting on GitHub', async () => {
        const observed: number[] = [];
        gate.onBlob = async () => {
            // Simulate a retry wait; the pool must have nothing checked out.
            await new Promise((resolve) => setTimeout(resolve, 25));
            observed.push(checkedOut());
        };

        const result = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: 'waits' });
        expect(result.analysisRunId).toBeTruthy();
        expect(observed).toHaveLength(2);
        expect(observed).toEqual([0, 0]);
    });

    it('aborts the job signal when a shutdown cannot wait for the job, so GitHub waits end', async () => {
        let receivedSignal: AbortSignal | undefined;
        gate.onBlob = (signal) =>
            new Promise<void>((_resolve, reject) => {
                receivedSignal = signal;
                signal?.addEventListener('abort', () => reject(new Error('The GitHub request was cancelled.')), { once: true });
            });

        const job = await enqueueIngestion(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: 'stuck' });
        const runner = createIngestionRunner({ pool: schema.pool, pollIntervalMs: 10, log: quiet });
        runner.start();

        const deadline = Date.now() + 5_000;
        while (!receivedSignal && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
        expect(receivedSignal?.aborted).toBe(false);

        const stopped = await runner.stop({ timeoutMs: 50 });
        expect(stopped).toEqual({ outcome: 'timed_out', activeJobId: job.id });
        expect(receivedSignal?.aborted).toBe(true);

        // The cancelled job then fails normally instead of waiting forever.
        let status = '';
        while (status !== 'failed' && Date.now() < deadline) {
            status = (await schema.pool.query('SELECT status FROM ingestion_jobs WHERE id = $1', [job.id])).rows[0].status;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(status).toBe('failed');
    });
});
