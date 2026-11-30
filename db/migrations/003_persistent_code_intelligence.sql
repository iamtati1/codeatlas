-- Migration 003: persistent code intelligence
--
-- Persists per-run AST analysis: symbol metadata, module references (with
-- their resolution), per-file analysis status, and unique file-level
-- dependency edges.
--
-- Additive and non-destructive:
--   * no table, column, or row is dropped;
--   * the only replaced object is the symbols UNIQUE key, which is swapped
--     for a strictly looser key (one more column), so no existing row can
--     violate it;
--   * symbols.analysis_run_id becomes NOT NULL only after a guard confirms
--     no row has a NULL run (the migration aborts otherwise).
--
-- Rollback: db/migrations/rollback/003_persistent_code_intelligence.down.sql
BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM symbols WHERE analysis_run_id IS NULL) THEN
        RAISE EXCEPTION
            'Migration 003 aborted: symbols rows without analysis_run_id exist. Assign them to an analysis run before applying.';
    END IF;
END $$;

CREATE TYPE symbol_export_type AS ENUM ('none', 'named', 'default');

CREATE TYPE module_reference_kind AS ENUM (
    'import',
    'export',
    'reexport',
    'export_all',
    'dynamic_import',
    'require'
);

-- resolved:   specifier matched a file in the repository
-- unresolved: relative/absolute specifier that matched no repository file
-- external:   bare specifier (package, Node built-in, or unsupported alias)
CREATE TYPE module_resolution AS ENUM ('resolved', 'unresolved', 'external');

CREATE TYPE file_analysis_status AS ENUM ('analyzed', 'skipped', 'timed_out', 'failed');

-- symbols: metadata the analyzer already produces ------------------------

ALTER TABLE symbols ALTER COLUMN analysis_run_id SET NOT NULL;

ALTER TABLE symbols
    ADD COLUMN name TEXT,
    ADD COLUMN start_column INTEGER NOT NULL DEFAULT 0 CHECK (start_column >= 0),
    ADD COLUMN end_column INTEGER NOT NULL DEFAULT 0 CHECK (end_column >= 0),
    ADD COLUMN export_type symbol_export_type NOT NULL DEFAULT 'none',
    ADD COLUMN modifiers TEXT[] NOT NULL DEFAULT '{}';

-- Two symbols can share a name and start line (e.g. `exports.a = 1; exports.a = 2;`).
-- The start column disambiguates them; analysis_run_id is now NOT NULL, so
-- the key is always enforced.
ALTER TABLE symbols
    DROP CONSTRAINT symbols_repository_file_id_qualified_name_start_line_analys_key;

ALTER TABLE symbols
    ADD CONSTRAINT symbols_run_file_position_key
    UNIQUE (analysis_run_id, repository_file_id, qualified_name, start_line, start_column);

CREATE INDEX symbols_run_qualified_name_idx ON symbols (analysis_run_id, qualified_name);

-- module_references: every import/export/require, resolved or not --------

CREATE TABLE module_references (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    analysis_run_id UUID NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
    repository_file_id UUID NOT NULL REFERENCES repository_files(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    kind module_reference_kind NOT NULL,
    specifier TEXT,
    bindings JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_type_only BOOLEAN NOT NULL DEFAULT false,
    start_line INTEGER NOT NULL CHECK (start_line > 0),
    end_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL CHECK (start_column >= 0),
    end_column INTEGER NOT NULL CHECK (end_column >= 0),
    resolution module_resolution,
    resolved_file_id UUID REFERENCES repository_files(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (end_line >= start_line),
    CHECK (resolution IS NULL OR specifier IS NOT NULL),
    CHECK (resolved_file_id IS NULL OR resolution = 'resolved'),
    UNIQUE (analysis_run_id, repository_file_id, ordinal)
);

CREATE INDEX module_references_file_idx ON module_references (repository_file_id);
CREATE INDEX module_references_run_target_idx
    ON module_references (analysis_run_id, resolved_file_id)
    WHERE resolved_file_id IS NOT NULL;

-- file_analyses: per-file outcome of each run -----------------------------

CREATE TABLE file_analyses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    analysis_run_id UUID NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
    repository_file_id UUID NOT NULL REFERENCES repository_files(id) ON DELETE CASCADE,
    status file_analysis_status NOT NULL,
    language TEXT,
    skip_reason TEXT,
    error_message TEXT,
    symbol_count INTEGER NOT NULL DEFAULT 0 CHECK (symbol_count >= 0),
    module_reference_count INTEGER NOT NULL DEFAULT 0 CHECK (module_reference_count >= 0),
    diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((status = 'skipped') = (skip_reason IS NOT NULL)),
    CHECK ((status = 'failed') = (error_message IS NOT NULL)),
    UNIQUE (analysis_run_id, repository_file_id)
);

CREATE INDEX file_analyses_file_idx ON file_analyses (repository_file_id);

-- dependency_edges: one file-level edge per (run, source, target, kind) ---

CREATE UNIQUE INDEX dependency_edges_run_file_pair_key
    ON dependency_edges (analysis_run_id, source_file_id, target_file_id, kind)
    WHERE source_symbol_id IS NULL AND target_symbol_id IS NULL;

COMMIT;
