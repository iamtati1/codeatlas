import type { Pool } from 'pg';
import { enqueueIngestion, IngestionInProgressError } from './ingestion-jobs.js';

/**
 * For the public demo (CODEATLAS_DEMO_SEED=true): queue a normal ingestion
 * for each allowlisted repository the demo user does not have yet, so a
 * fresh deployment fills itself through the real ingestion pipeline. A
 * repository that exists (even if its last run failed) is left alone; it can
 * be re-ingested from the app.
 */
export async function seedDemoRepositories(
    pool: Pool,
    { email, repositories }: { email: string; repositories: readonly string[] }
): Promise<string[]> {
    if (repositories.length === 0) return [];

    const user = await pool.query<{ id: string }>(
        `INSERT INTO users (email) VALUES ($1)
         ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
         RETURNING id`,
        [email]
    );
    const ownerUserId = user.rows[0]!.id;

    const queued: string[] = [];
    for (const name of repositories) {
        const [owner, repo] = name.split('/');
        if (!owner || !repo) continue;
        const existing = await pool.query(
            'SELECT 1 FROM repositories WHERE owner_user_id = $1 AND lower(full_name) = lower($2) LIMIT 1',
            [ownerUserId, name]
        );
        if (existing.rowCount) continue;
        try {
            await enqueueIngestion(pool, { ownerUserId, owner, repo });
            queued.push(name);
        } catch (error) {
            if (!(error instanceof IngestionInProgressError)) throw error;
        }
    }
    return queued;
}
