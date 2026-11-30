
import type { Pool, PoolClient } from 'pg';

/**
 * Runs `work` inside one `REPEATABLE READ READ ONLY` transaction, so every
 * query it makes sees the same database snapshot.
 *
 * Ingestion replaces a repository's visible state (its `repository_files`
 * and its latest successful run) in a single commit. Reading inside one
 * snapshot means a request sees that commit entirely or not at all, never a
 * mix of two runs. Read-only REPEATABLE READ transactions cannot fail with
 * serialization errors in PostgreSQL, so no retry is needed.
 */
export async function withReadSnapshot<T>(
    pool: Pick<Pool, 'connect'>,
    work: (client: PoolClient) => Promise<T>
): Promise<T> {
    const client = await pool.connect();

    try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const result = await work(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}
