import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from '../test-support/database.js';
import { seedDemoRepositories } from './demo-seed.js';

describe.skipIf(!TEST_DATABASE_URL)('demo seed (PostgreSQL)', () => {
    let schema: TestSchema;
    const email = 'demo@codeatlas.invalid';

    beforeAll(async () => {
        schema = await createTestSchema();
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    it('queues a missing allowlisted repository once, as the demo user, and nothing when it exists', async () => {
        const pool = schema.pool;
        expect(await seedDemoRepositories(pool, { email, repositories: ['iamtati1/codeatlas'] })).toEqual(['iamtati1/codeatlas']);

        const jobs = await pool.query(
            `SELECT j.github_owner, j.github_repo, j.status, u.email
               FROM ingestion_jobs j JOIN users u ON u.id = j.owner_user_id`
        );
        expect(jobs.rows).toEqual([{ github_owner: 'iamtati1', github_repo: 'codeatlas', status: 'queued', email }]);

        // A restart while the job is still queued does not queue a second one.
        expect(await seedDemoRepositories(pool, { email, repositories: ['iamtati1/codeatlas'] })).toEqual([]);

        // Once the repository exists, it is left alone (re-ingest from the app instead).
        const user = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
        await pool.query("UPDATE ingestion_jobs SET status = 'failed', started_at = now(), completed_at = now(), error_summary = 'test'");
        await pool.query(
            `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url)
             VALUES ($1, 1, 'iamtati1/codeatlas', 'main', 'public', 'https://github.com/iamtati1/codeatlas')`,
            [user.rows[0]!.id]
        );
        expect(await seedDemoRepositories(pool, { email, repositories: ['IamTati1/CodeAtlas'] })).toEqual([]);
        expect((await pool.query('SELECT count(*)::int AS n FROM ingestion_jobs')).rows[0].n).toBe(1);
    });

    it('does nothing without an allowlist', async () => {
        expect(await seedDemoRepositories(schema.pool, { email, repositories: [] })).toEqual([]);
    });
});
