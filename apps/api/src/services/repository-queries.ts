
import type { Pool, PoolClient } from 'pg';
import { listActiveJobsForOwner, type IngestionJob } from './ingestion-jobs.js';

/**
 * Owner-scoped repository reads. Every query filters on
 * `repositories.owner_user_id`; a repository that belongs to someone else
 * is indistinguishable from one that does not exist.
 */
type Queryable = Pick<Pool | PoolClient, 'query'>;

export interface RunSummary {
    id: string;
    status: string;
    commitSha: string;
    analyzerVersion: string;
    startedAt: Date | null;
    completedAt: Date | null;
    errorSummary: string | null;
}

export interface RepositorySummary {
    id: string;
    fullName: string;
    description: string | null;
    defaultBranch: string;
    visibility: string;
    htmlUrl: string;
    indexingStatus: string;
    lastIndexedAt: Date | null;
    latestRun: RunSummary | null;
    latestSucceededRun: RunSummary | null;
    activeJob: IngestionJob | null;
}

const REPOSITORY_COLUMNS = `
    id, full_name, description, default_branch, visibility, html_url, indexing_status, last_indexed_at
`;

export async function listRepositoriesForOwner(db: Queryable, ownerUserId: string): Promise<RepositorySummary[]> {
    const repositories = await db.query(
        `SELECT ${REPOSITORY_COLUMNS} FROM repositories WHERE owner_user_id = $1 ORDER BY lower(full_name), id`,
        [ownerUserId]
    );

    return withRunsAndJobs(db, ownerUserId, repositories.rows);
}

export async function getRepositoryForOwner(
    db: Queryable,
    repositoryId: string,
    ownerUserId: string
): Promise<RepositorySummary | null> {
    const repositories = await db.query(
        `SELECT ${REPOSITORY_COLUMNS} FROM repositories WHERE id = $1 AND owner_user_id = $2`,
        [repositoryId, ownerUserId]
    );

    if (repositories.rows.length === 0) {
        return null;
    }

    const [summary] = await withRunsAndJobs(db, ownerUserId, repositories.rows);
    return summary ?? null;
}

async function withRunsAndJobs(
    db: Queryable,
    ownerUserId: string,
    rows: Record<string, unknown>[]
): Promise<RepositorySummary[]> {
    if (rows.length === 0) {
        return [];
    }

    const repositoryIds = rows.map((row) => row.id as string);
    const latestRuns = await latestRunsByRepository(db, repositoryIds, null);
    const latestSucceeded = await latestRunsByRepository(db, repositoryIds, 'succeeded');
    const activeJobs = await listActiveJobsForOwner(db, ownerUserId);

    return rows.map((row) => {
        const id = row.id as string;
        const fullName = row.full_name as string;

        return {
            id,
            fullName,
            description: (row.description as string | null) ?? null,
            defaultBranch: row.default_branch as string,
            visibility: row.visibility as string,
            htmlUrl: row.html_url as string,
            indexingStatus: row.indexing_status as string,
            lastIndexedAt: (row.last_indexed_at as Date | null) ?? null,
            latestRun: latestRuns.get(id) ?? null,
            latestSucceededRun: latestSucceeded.get(id) ?? null,
            // A first ingestion's job has no repository id until the run is
            // created, so jobs also match by owner/name (case-insensitive).
            activeJob:
                activeJobs.find(
                    (job) =>
                        job.repositoryId === id ||
                        `${job.githubOwner}/${job.githubRepo}`.toLowerCase() === fullName.toLowerCase()
                ) ?? null,
        };
    });
}

async function latestRunsByRepository(
    db: Queryable,
    repositoryIds: string[],
    status: 'succeeded' | null
): Promise<Map<string, RunSummary>> {
    const result = await db.query(
        `
        SELECT DISTINCT ON (repository_id)
            id, repository_id, status, commit_sha, analyzer_version, started_at, completed_at, error_summary
        FROM analysis_runs
        WHERE repository_id = ANY($1::uuid[])
          AND ($2::analysis_status IS NULL OR status = $2::analysis_status)
        ORDER BY repository_id,
            -- The latest successful run is chosen exactly as the explorer and
            -- assistant choose their snapshot; any other run is the newest attempt.
            CASE WHEN $2::analysis_status IS NULL THEN NULL ELSE completed_at END DESC NULLS LAST,
            created_at DESC, id DESC
        `,
        [repositoryIds, status]
    );

    return new Map(
        result.rows.map((row) => [
            row.repository_id as string,
            {
                id: row.id,
                status: row.status,
                commitSha: row.commit_sha,
                analyzerVersion: row.analyzer_version,
                startedAt: row.started_at,
                completedAt: row.completed_at,
                errorSummary: row.error_summary,
            },
        ])
    );
}
