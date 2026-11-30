-- Migration 004: ingestion jobs
--
-- Tracks repository ingestions requested through the API, from the moment
-- they are queued (before a repository row or analysis run exists) until
-- they succeed or fail.
--
-- Additive: creates one enum and one table; no existing table, column, or
-- row is changed.
--
-- Rollback: db/migrations/rollback/004_ingestion_jobs.down.sql
BEGIN;

CREATE TYPE ingestion_job_status AS ENUM ('queued', 'running', 'succeeded', 'failed');

CREATE TABLE ingestion_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    github_owner TEXT NOT NULL CHECK (length(github_owner) BETWEEN 1 AND 100),
    github_repo TEXT NOT NULL CHECK (length(github_repo) BETWEEN 1 AND 100),
    -- Set once ingestion has created or found the repository and its run.
    repository_id UUID REFERENCES repositories(id) ON DELETE SET NULL,
    analysis_run_id UUID REFERENCES analysis_runs(id) ON DELETE SET NULL,
    status ingestion_job_status NOT NULL DEFAULT 'queued',
    phase TEXT,
    progress JSONB NOT NULL DEFAULT '{}'::jsonb,
    error_summary TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((status = 'failed') = (error_summary IS NOT NULL)),
    CHECK ((status IN ('succeeded', 'failed')) = (completed_at IS NOT NULL)),
    CHECK (status = 'queued' OR started_at IS NOT NULL)
);

-- At most one queued or running job per owner and GitHub repository
-- (GitHub names are case-insensitive). This rejects duplicate requests; it
-- is not a lock against concurrent ingestion of the same repository.
CREATE UNIQUE INDEX ingestion_jobs_one_active_per_repository
    ON ingestion_jobs (owner_user_id, lower(github_owner), lower(github_repo))
    WHERE status IN ('queued', 'running');

-- The runner claims the oldest queued job.
CREATE INDEX ingestion_jobs_status_created_idx ON ingestion_jobs (status, created_at);

CREATE INDEX ingestion_jobs_owner_created_idx ON ingestion_jobs (owner_user_id, created_at DESC);
CREATE INDEX ingestion_jobs_repository_idx ON ingestion_jobs (repository_id);

COMMIT;
