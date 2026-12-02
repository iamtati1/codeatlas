-- Candidate A2: generated stored column + run index, no GIN.
ALTER TABLE code_chunks
    ADD COLUMN search_vector tsvector
    GENERATED ALWAYS AS (
        to_tsvector('simple'::regconfig,
            left(content, 200000) || ' ' ||
            regexp_replace(regexp_replace(regexp_replace(regexp_replace(left(content, 200000),
                '([a-z0-9])([A-Z])', '\1 \2', 'g'),
                '([A-Z]+)([A-Z][a-z])', '\1 \2', 'g'),
                '([A-Za-z])([0-9])', '\1 \2', 'g'),
                '[_$./-]+', ' ', 'g'))
    ) STORED;
CREATE INDEX code_chunks_analysis_run_idx ON code_chunks (analysis_run_id);
