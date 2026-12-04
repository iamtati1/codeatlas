-- Migration 006: stored full-text vectors for assistant code search
--
-- Assistant code search used to build one tsvector per chunk on every
-- question (to_tsvector plus four regexp passes), which made common-word
-- questions take seconds on a few thousand chunks. This stores the vector
-- once, when the chunk is written. Measurements and alternatives:
-- docs/proposals/CHUNK_SEARCH_VECTOR.md.
--
-- - code_chunk_search_vector(content): the one definition of the vector:
--   'simple' configuration over the first 200,000 characters plus their
--   identifier-split form, exactly what services/retrieval/lexical.ts built
--   per query before, so matching and ranking are unchanged.
-- - code_chunks.search_vector: filled for existing rows here; NOT NULL after.
-- - A BEFORE INSERT/UPDATE trigger fills the vector when a writer leaves it
--   NULL, and recomputes it when content changes. Ingestion copies vectors
--   forward for reused chunks instead of recomputing them.
-- - code_chunks_analysis_run_idx: search reads one run's chunks.
--
-- Additive. Stop the API first: ADD COLUMN takes an ACCESS EXCLUSIVE lock on
-- code_chunks that is held until COMMIT, i.e. for the whole backfill (about
-- 0.4 ms per chunk). One transaction: a failure leaves the schema unchanged
-- and the migration can be run again (then VACUUM to reclaim the aborted
-- backfill). Requires PostgreSQL 14+.
--
-- Rollback: db/migrations/rollback/006_code_chunk_search_vector.down.sql
BEGIN;

CREATE FUNCTION code_chunk_search_vector(content text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN to_tsvector('simple'::regconfig,
        left(content, 200000) || ' ' ||
        regexp_replace(regexp_replace(regexp_replace(regexp_replace(left(content, 200000),
            '([a-z0-9])([A-Z])', '\1 \2', 'g'),
            '([A-Z]+)([A-Z][a-z])', '\1 \2', 'g'),
            '([A-Za-z])([0-9])', '\1 \2', 'g'),
            '[_$./-]+', ' ', 'g'));

ALTER TABLE code_chunks ADD COLUMN search_vector tsvector;

UPDATE code_chunks SET search_vector = code_chunk_search_vector(content);

ALTER TABLE code_chunks ALTER COLUMN search_vector SET NOT NULL;

CREATE FUNCTION code_chunks_fill_search_vector() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.search_vector IS NULL THEN
            NEW.search_vector := code_chunk_search_vector(NEW.content);
        END IF;
    ELSIF NEW.content IS DISTINCT FROM OLD.content THEN
        NEW.search_vector := code_chunk_search_vector(NEW.content);
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER code_chunks_fill_search_vector
    BEFORE INSERT OR UPDATE OF content ON code_chunks
    FOR EACH ROW EXECUTE FUNCTION code_chunks_fill_search_vector();

CREATE INDEX code_chunks_analysis_run_idx ON code_chunks (analysis_run_id);

COMMIT;

ANALYZE code_chunks;
