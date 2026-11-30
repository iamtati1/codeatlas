-- Rollback for migration 004 (ingestion jobs).
--
-- NOT a forward migration: never apply this as part of normal setup.
--
-- DESTRUCTIVE for ingestion job history only: drops ingestion_jobs and its
-- enum. Repositories, analysis runs, and all persisted code intelligence are
-- untouched. Run only with explicit approval, after a backup.
BEGIN;

DROP TABLE ingestion_jobs;
DROP TYPE ingestion_job_status;

COMMIT;
