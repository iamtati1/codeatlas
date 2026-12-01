import type { Pool } from 'pg';

/**
 * Analysis-run retention.
 *
 * A run is prunable only if ALL of these hold:
 * - it succeeded (queued, running, failed and cancelled runs are kept: they
 *   hold no snapshot data and are the history the Overview shows);
 * - it is not its repository's latest successful run;
 * - no message and no citation references it.
 *
 * Each deletion runs in its own transaction that locks the run row and
 * re-checks every condition, so a run that becomes referenced (or becomes
 * the latest) between listing and deleting is skipped. Foreign keys from
 * messages and citations (NO ACTION) make deleting a referenced run fail
 * even if this check were bypassed.
 *
 * Deleting a run cascades to its own chunks, symbols, module references,
 * file analyses and dependency edges; ingestion jobs keep their row with
 * `analysis_run_id` set to NULL. Citations never depend on a run's chunks:
 * they store the cited text.
 */

const PRUNABLE = `
    r.status = 'succeeded'
    AND r.id <> (
        SELECT latest.id FROM analysis_runs latest
        WHERE latest.repository_id = r.repository_id AND latest.status = 'succeeded'
        ORDER BY latest.completed_at DESC NULLS LAST, latest.created_at DESC
        LIMIT 1
    )
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.analysis_run_id = r.id)
    AND NOT EXISTS (SELECT 1 FROM message_citations c WHERE c.analysis_run_id = r.id)
`;

export interface RetentionCandidate {
    runId: string;
    repositoryId: string;
    completedAt: Date | null;
}

export interface RetentionResult {
    dryRun: boolean;
    candidates: RetentionCandidate[];
    deleted: string[];
    skipped: string[];
}

export async function findPrunableRuns(
    pool: Pick<Pool, 'query'>,
    options: { repositoryId?: string; limit: number }
): Promise<RetentionCandidate[]> {
    const result = await pool.query(
        `
        SELECT r.id, r.repository_id, r.completed_at
        FROM analysis_runs r
        WHERE ($1::uuid IS NULL OR r.repository_id = $1) AND ${PRUNABLE}
        ORDER BY r.completed_at NULLS FIRST, r.created_at, r.id
        LIMIT $2
        `,
        [options.repositoryId ?? null, options.limit]
    );
    return result.rows.map((row) => ({ runId: row.id, repositoryId: row.repository_id, completedAt: row.completed_at }));
}

export async function pruneAnalysisRuns(
    pool: Pool,
    options: { repositoryId?: string; limit?: number; dryRun?: boolean } = {}
): Promise<RetentionResult> {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 10)), 100);
    const dryRun = options.dryRun ?? true;
    const candidates = await findPrunableRuns(pool, { repositoryId: options.repositoryId, limit });
    const result: RetentionResult = { dryRun, candidates, deleted: [], skipped: [] };
    if (dryRun) return result;

    for (const candidate of candidates) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const locked = await client.query(`SELECT r.id FROM analysis_runs r WHERE r.id = $1 AND ${PRUNABLE} FOR UPDATE`, [candidate.runId]);
            if (locked.rowCount !== 1) {
                await client.query('ROLLBACK');
                result.skipped.push(candidate.runId);
                continue;
            }
            await client.query('DELETE FROM analysis_runs WHERE id = $1', [candidate.runId]);
            await client.query('COMMIT');
            result.deleted.push(candidate.runId);
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            result.skipped.push(candidate.runId);
            if ((error as { code?: string }).code !== '23503') throw error;
        } finally {
            client.release();
        }
    }
    return result;
}
