-- Rollback for migration 003 (persistent code intelligence).
--
-- NOT a forward migration: never apply this as part of normal setup.
--
-- DESTRUCTIVE: drops module_references and file_analyses and the symbol
-- metadata columns added by 003, so all persisted module references,
-- per-file analysis outcomes, and symbol name/column/export/modifier data
-- are lost. Symbols, dependency edges, and every pre-003 column are kept.
-- Run only with explicit approval, after a backup.
--
-- Restoring the original symbols UNIQUE key fails (and the whole rollback
-- is aborted) if rows now differ only by start_column; resolve those first.
BEGIN;

DROP INDEX dependency_edges_run_file_pair_key;

DROP TABLE file_analyses;
DROP TABLE module_references;

DROP INDEX symbols_run_qualified_name_idx;
ALTER TABLE symbols DROP CONSTRAINT symbols_run_file_position_key;
ALTER TABLE symbols
    ADD CONSTRAINT symbols_repository_file_id_qualified_name_start_line_analys_key
    UNIQUE (repository_file_id, qualified_name, start_line, analysis_run_id);

ALTER TABLE symbols
    DROP COLUMN name,
    DROP COLUMN start_column,
    DROP COLUMN end_column,
    DROP COLUMN export_type,
    DROP COLUMN modifiers;

ALTER TABLE symbols ALTER COLUMN analysis_run_id DROP NOT NULL;

DROP TYPE file_analysis_status;
DROP TYPE module_resolution;
DROP TYPE module_reference_kind;
DROP TYPE symbol_export_type;

COMMIT;
