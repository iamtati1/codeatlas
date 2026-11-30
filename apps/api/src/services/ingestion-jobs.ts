
import type { Pool, PoolClient } from 'pg';

/**
 * Persistence for ingestion jobs (migration 004). Jobs are the user-visible
 * handle for an ingestion: they exist before the repository row or the
 * analysis run, and link to both once ingestion creates them.
 */
type Queryable = Pick<Pool | PoolClient, 'query'>;

export type IngestionJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface IngestionJob {
    id: string;
    ownerUserId: string;
    githubOwner: string;
    githubRepo: string;
    repositoryId: string | null;
    analysisRunId: string | null;
    status: IngestionJobStatus;
    phase: string | null;
    progress: Record<string, unknown>;
    errorSummary: string | null;
    createdAt: Date;
    startedAt: Date | null;
    completedAt: Date | null;
    updatedAt: Date;
}

/** State written while a job runs and when it finishes. */
export interface JobProgressState {
    phase: string | null;
    progress: Record<string, unknown>;
    repositoryId: string | null;
    analysisRunId: string | null;
}

export const INTERRUPTED_JOB_MESSAGE =
    'Interrupted: the API process stopped before this ingestion finished.';

const MAX_ERROR_SUMMARY_LENGTH = 2_000;
const ACTIVE_JOB_INDEX = 'ingestion_jobs_one_active_per_repository';

export class IngestionInProgressError extends Error {
    constructor(readonly jobId: string) {
        super('An ingestion for this repository is already queued or running.');
        this.name = 'IngestionInProgressError';
    }
}

const JOB_COLUMNS = `
    id, owner_user_id, github_owner, github_repo, repository_id, analysis_run_id,
    status, phase, progress, error_summary, created_at, started_at, completed_at, updated_at
`;

export function toJob(row: Record<string, unknown>): IngestionJob {
    return {
        id: row.id as string,
        ownerUserId: row.owner_user_id as string,
        githubOwner: row.github_owner as string,
        githubRepo: row.github_repo as string,
        repositoryId: (row.repository_id as string | null) ?? null,
        analysisRunId: (row.analysis_run_id as string | null) ?? null,
        status: row.status as IngestionJobStatus,
        phase: (row.phase as string | null) ?? null,
        progress: (row.progress as Record<string, unknown>) ?? {},
        errorSummary: (row.error_summary as string | null) ?? null,
        createdAt: row.created_at as Date,
        startedAt: (row.started_at as Date | null) ?? null,
        completedAt: (row.completed_at as Date | null) ?? null,
        updatedAt: row.updated_at as Date,
    };
}

/**
 * Queues an ingestion. Throws IngestionInProgressError (with the existing
 * job's id) when the owner already has a queued or running job for the same
 * repository, compared case-insensitively.
 */
export async function enqueueIngestion(
    db: Queryable,
    input: { ownerUserId: string; owner: string; repo: string; repositoryId?: string | null }
): Promise<IngestionJob> {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const result = await db.query(
                `
                INSERT INTO ingestion_jobs (owner_user_id, github_owner, github_repo, repository_id)
                VALUES ($1, $2, $3, $4)
                RETURNING ${JOB_COLUMNS}
                `,
                [input.ownerUserId, input.owner, input.repo, input.repositoryId ?? null]
            );

            return toJob(result.rows[0]);
        } catch (error) {
            const pgError = error as { code?: string; constraint?: string };

            if (pgError.code !== '23505' || pgError.constraint !== ACTIVE_JOB_INDEX) {
                throw error;
            }

            const active = await db.query(
                `
                SELECT id FROM ingestion_jobs
                WHERE owner_user_id = $1
                  AND lower(github_owner) = lower($2)
                  AND lower(github_repo) = lower($3)
                  AND status IN ('queued', 'running')
                `,
                [input.ownerUserId, input.owner, input.repo]
            );

            if (active.rows[0]) {
                throw new IngestionInProgressError(active.rows[0].id);
            }

            // The active job finished between the insert and the lookup; retry once.
        }
    }

    throw new Error('Could not queue the ingestion; please retry.');
}

export async function getJobForOwner(
    db: Queryable,
    jobId: string,
    ownerUserId: string
): Promise<IngestionJob | null> {
    const result = await db.query(
        `SELECT ${JOB_COLUMNS} FROM ingestion_jobs WHERE id = $1 AND owner_user_id = $2`,
        [jobId, ownerUserId]
    );

    return result.rows[0] ? toJob(result.rows[0]) : null;
}

export async function listRecentJobsForOwner(
    db: Queryable,
    ownerUserId: string,
    limit: number
): Promise<IngestionJob[]> {
    const result = await db.query(
        `
        SELECT ${JOB_COLUMNS} FROM ingestion_jobs
        WHERE owner_user_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2
        `,
        [ownerUserId, limit]
    );

    return result.rows.map(toJob);
}

/** The owner's queued and running jobs, newest first. */
export async function listActiveJobsForOwner(db: Queryable, ownerUserId: string): Promise<IngestionJob[]> {
    const result = await db.query(
        `
        SELECT ${JOB_COLUMNS} FROM ingestion_jobs
        WHERE owner_user_id = $1 AND status IN ('queued', 'running')
        ORDER BY created_at DESC, id DESC
        `,
        [ownerUserId]
    );

    return result.rows.map(toJob);
}

/** Atomically moves the oldest queued job to `running`. */
export async function claimNextJob(db: Queryable): Promise<IngestionJob | null> {
    const result = await db.query(
        `
        UPDATE ingestion_jobs
        SET status = 'running', started_at = now(), updated_at = now(), phase = 'starting'
        WHERE id = (
            SELECT id FROM ingestion_jobs
            WHERE status = 'queued'
            ORDER BY created_at, id
            FOR UPDATE SKIP LOCKED
            LIMIT 1
        )
        RETURNING ${JOB_COLUMNS}
        `
    );

    return result.rows[0] ? toJob(result.rows[0]) : null;
}

/** Returns a claimed job to the queue without running it. */
export async function releaseJob(db: Queryable, jobId: string): Promise<void> {
    await db.query(
        `
        UPDATE ingestion_jobs
        SET status = 'queued', started_at = NULL, phase = NULL, updated_at = now()
        WHERE id = $1 AND status = 'running'
        `,
        [jobId]
    );
}

/** Writes in-progress state. A no-op once the job is no longer running. */
export async function recordJobProgress(db: Queryable, jobId: string, state: JobProgressState): Promise<void> {
    await db.query(
        `
        UPDATE ingestion_jobs
        SET phase = $2,
            progress = $3::jsonb,
            repository_id = COALESCE($4, repository_id),
            analysis_run_id = COALESCE($5, analysis_run_id),
            updated_at = now()
        WHERE id = $1 AND status = 'running'
        `,
        [jobId, state.phase, JSON.stringify(state.progress), state.repositoryId, state.analysisRunId]
    );
}

/** Marks a running job succeeded. Returns false if it was no longer running. */
export async function completeJob(db: Queryable, jobId: string, state: JobProgressState): Promise<boolean> {
    const result = await db.query(
        `
        UPDATE ingestion_jobs
        SET status = 'succeeded',
            phase = $2,
            progress = $3::jsonb,
            repository_id = COALESCE($4, repository_id),
            analysis_run_id = COALESCE($5, analysis_run_id),
            completed_at = now(),
            updated_at = now()
        WHERE id = $1 AND status = 'running'
        `,
        [jobId, state.phase, JSON.stringify(state.progress), state.repositoryId, state.analysisRunId]
    );

    return result.rowCount === 1;
}

/** Marks a running job failed. Returns false if it was no longer running. */
export async function failJob(
    db: Queryable,
    jobId: string,
    state: JobProgressState & { errorSummary: string }
): Promise<boolean> {
    const result = await db.query(
        `
        UPDATE ingestion_jobs
        SET status = 'failed',
            error_summary = $6,
            phase = $2,
            progress = $3::jsonb,
            repository_id = COALESCE($4, repository_id),
            analysis_run_id = COALESCE($5, analysis_run_id),
            completed_at = now(),
            updated_at = now()
        WHERE id = $1 AND status = 'running'
        `,
        [
            jobId,
            state.phase,
            JSON.stringify(state.progress),
            state.repositoryId,
            state.analysisRunId,
            truncateError(state.errorSummary),
        ]
    );

    return result.rowCount === 1;
}

export interface RecoveryReport {
    jobs: string[];
    analysisRuns: string[];
    repositories: string[];
}

/**
 * Startup recovery for the single-process runner: every job still
 * `running` belongs to a process that no longer exists. Marks those jobs,
 * their unfinished analysis runs, and their repositories' `indexing` status
 * as failed, in one transaction. Queued jobs are left for the runner.
 * Successful runs and their snapshot data are never modified.
 *
 * A run belongs to an interrupted job when it is the job's linked run, or
 * when it is still `running` for the job's repository and was created after
 * the job started (covering a crash before the run id was recorded). The
 * repository is the linked one, or the owner's repository with the job's
 * `owner/repo` name.
 */
export async function recoverInterruptedJobs(pool: Pool): Promise<RecoveryReport> {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const jobs = await client.query(
            `
            UPDATE ingestion_jobs
            SET status = 'failed',
                error_summary = $1,
                completed_at = now(),
                updated_at = now()
            WHERE status = 'running'
            RETURNING id, owner_user_id, github_owner, github_repo, repository_id, analysis_run_id, started_at
            `,
            [INTERRUPTED_JOB_MESSAGE]
        );

        if (jobs.rows.length === 0) {
            await client.query('COMMIT');
            return { jobs: [], analysisRuns: [], repositories: [] };
        }

        const interrupted = JSON.stringify(
            jobs.rows.map((row) => ({
                owner_user_id: row.owner_user_id,
                full_name: `${row.github_owner}/${row.github_repo}`,
                repository_id: row.repository_id,
                analysis_run_id: row.analysis_run_id,
                started_at: row.started_at,
            }))
        );

        const repositories = await client.query(
            `
            WITH interrupted AS (
                SELECT * FROM jsonb_to_recordset($1::jsonb) AS j(
                    owner_user_id uuid, full_name text, repository_id uuid,
                    analysis_run_id uuid, started_at timestamptz
                )
            )
            SELECT DISTINCT r.id, i.started_at, i.analysis_run_id
            FROM interrupted i
            JOIN repositories r
              ON r.id = i.repository_id
              OR (r.owner_user_id = i.owner_user_id AND lower(r.full_name) = lower(i.full_name))
            `,
            [interrupted]
        );

        const runs = await client.query(
            `
            WITH interrupted AS (
                SELECT * FROM jsonb_to_recordset($1::jsonb) AS j(
                    analysis_run_id uuid, repository_id uuid, started_at timestamptz
                )
            )
            UPDATE analysis_runs AS run
            SET status = 'failed',
                completed_at = now(),
                error_summary = $2
            FROM interrupted i
            WHERE run.status = 'running'
              AND (
                  run.id = i.analysis_run_id
                  OR (run.repository_id = i.repository_id AND run.created_at >= i.started_at)
              )
            RETURNING run.id
            `,
            [
                JSON.stringify([
                    ...jobs.rows
                        .filter((row) => row.analysis_run_id)
                        .map((row) => ({ analysis_run_id: row.analysis_run_id, repository_id: null, started_at: null })),
                    ...repositories.rows.map((row) => ({
                        analysis_run_id: null,
                        repository_id: row.id,
                        started_at: row.started_at,
                    })),
                ]),
                INTERRUPTED_JOB_MESSAGE,
            ]
        );

        const repositoryIds = [...new Set(repositories.rows.map((row) => row.id as string))];
        const resetRepositories = await client.query(
            `
            UPDATE repositories
            SET indexing_status = 'failed', updated_at = now()
            WHERE id = ANY($1::uuid[]) AND indexing_status = 'indexing'
            RETURNING id
            `,
            [repositoryIds]
        );

        await client.query('COMMIT');

        return {
            jobs: jobs.rows.map((row) => row.id),
            analysisRuns: [...new Set(runs.rows.map((row) => row.id as string))],
            repositories: resetRepositories.rows.map((row) => row.id),
        };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

function truncateError(message: string): string {
    return message.length > MAX_ERROR_SUMMARY_LENGTH
        ? `${message.slice(0, MAX_ERROR_SUMMARY_LENGTH - 1)}…`
        : message;
}
