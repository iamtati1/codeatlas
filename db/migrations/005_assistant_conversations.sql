-- Migration 005: repository assistant conversations and snapshot-bound citations
--
-- `conversations` and `messages` were created in 001 and never used. This
-- migration makes them usable for repository Q&A:
--
-- - Every assistant answer records the analysis run it was generated from
--   (`messages.analysis_run_id`), its lifecycle (`status`), and how it ended.
-- - `message_citations` stores each validated citation with the exact cited
--   text and its SHA-256, so a citation stays readable and verifiable after
--   newer ingestions, file changes, file deletion, or run retention.
-- - Runs referenced by messages or citations cannot be deleted (plain
--   foreign keys, NO ACTION), so retention can never orphan an answer.
--
-- Additive: adds columns (with defaults), constraints validated only for new
-- rows, indexes, and one table. No existing column, row, or constraint is
-- changed or removed.
--
-- Rollback: db/migrations/rollback/005_assistant_conversations.down.sql
BEGIN;

ALTER TABLE messages
    ADD COLUMN analysis_run_id UUID REFERENCES analysis_runs(id),
    ADD COLUMN status TEXT NOT NULL DEFAULT 'complete',
    ADD COLUMN error_code TEXT,
    ADD COLUMN completed_at TIMESTAMPTZ;

-- NOT VALID: enforced for every new or updated row without rejecting any
-- pre-existing rows (the table has been unused, but the migration stays safe).
ALTER TABLE messages
    ADD CONSTRAINT messages_status_check
        CHECK (status IN ('streaming', 'complete', 'insufficient_evidence', 'failed', 'cancelled')) NOT VALID,
    ADD CONSTRAINT messages_assistant_run_check
        CHECK (role <> 'assistant' OR analysis_run_id IS NOT NULL) NOT VALID,
    ADD CONSTRAINT messages_error_code_check
        CHECK ((status IN ('failed', 'cancelled')) = (error_code IS NOT NULL)) NOT VALID;

-- One answer in progress per conversation.
CREATE UNIQUE INDEX messages_one_streaming_per_conversation
    ON messages (conversation_id) WHERE status = 'streaming';

CREATE INDEX messages_analysis_run_idx
    ON messages (analysis_run_id) WHERE analysis_run_id IS NOT NULL;

CREATE INDEX conversations_repository_updated_idx
    ON conversations (repository_id, user_id, updated_at DESC);

CREATE TABLE message_citations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    -- 1-based number shown in the answer text as [[cite:n]].
    ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
    repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    analysis_run_id UUID NOT NULL REFERENCES analysis_runs(id),
    -- Null once the file is removed from the repository; path and text remain.
    repository_file_id UUID REFERENCES repository_files(id) ON DELETE SET NULL,
    path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 1024),
    kind TEXT NOT NULL CHECK (kind IN ('code', 'docs')),
    start_line INTEGER NOT NULL CHECK (start_line > 0),
    end_line INTEGER NOT NULL,
    cited_text TEXT NOT NULL,
    cited_text_sha256 TEXT NOT NULL CHECK (cited_text_sha256 ~ '^[0-9a-f]{64}$'),
    file_sha256 TEXT NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (end_line >= start_line),
    UNIQUE (message_id, ordinal)
);

CREATE INDEX message_citations_run_idx ON message_citations (analysis_run_id);

COMMIT;
