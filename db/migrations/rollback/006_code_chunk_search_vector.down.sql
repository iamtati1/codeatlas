-- Rollback for migration 006 (stored code-chunk search vectors).
--
-- NOT a forward migration: never apply this as part of normal setup.
--
-- Removes only derived data: every vector can be recomputed from
-- code_chunks.content, so no source data is lost. Revert the application
-- code that reads or writes search_vector BEFORE running this, or code search
-- will fail on the missing column. Takes an ACCESS EXCLUSIVE lock on
-- code_chunks briefly (DROP COLUMN is a catalog change; no table rewrite).
BEGIN;

DROP TRIGGER IF EXISTS code_chunks_fill_search_vector ON code_chunks;
DROP FUNCTION IF EXISTS code_chunks_fill_search_vector();
DROP INDEX IF EXISTS code_chunks_analysis_run_idx;
ALTER TABLE code_chunks DROP COLUMN IF EXISTS search_vector;
DROP FUNCTION IF EXISTS code_chunk_search_vector(text);

COMMIT;
