-- Rollback for migration 005 (assistant conversations and citations).
--
-- NOT a forward migration: never apply this as part of normal setup.
--
-- DESTRUCTIVE for assistant data only: drops message_citations and the
-- columns, constraints and indexes 005 added to messages and conversations.
-- Messages themselves (created by 001) are kept, without their run links.
-- Repositories, analysis runs and code intelligence are untouched. Run only
-- with explicit approval, after a backup.
BEGIN;

DROP TABLE message_citations;

DROP INDEX conversations_repository_updated_idx;
DROP INDEX messages_analysis_run_idx;
DROP INDEX messages_one_streaming_per_conversation;

ALTER TABLE messages
    DROP CONSTRAINT messages_error_code_check,
    DROP CONSTRAINT messages_assistant_run_check,
    DROP CONSTRAINT messages_status_check,
    DROP COLUMN completed_at,
    DROP COLUMN error_code,
    DROP COLUMN status,
    DROP COLUMN analysis_run_id;

COMMIT;
