# Data model

The initial SQL migration defines these entities:

- `users`: application identity.
- `github_accounts`: GitHub identity and encrypted token reference (never raw token). *Reserved; not used yet.*
- `repositories`: connected repository metadata and indexing status.
- `repository_files`: file metadata (path, extension-based language, size, binary flag) and content hash. The file's text is stored in `code_chunks`, not here.
- `analysis_runs`: repeatable analysis jobs and their lifecycle.
- `symbols`: functions/classes/types discovered by parsers.
- `dependency_edges`: directed relationships between files or symbols. Only file-level `imports` edges are written today.
- `code_chunks`: the source text of each analyzed snapshot, in 100-line chunks with line ranges and a SHA-256 hash. The `embedding` column is reserved and not used yet.
- `conversations` and `messages`: repository-scoped assistant conversations. Used since migration 005 (see below).

Migration 003 (`003_persistent_code_intelligence.sql`) adds persisted code intelligence:

- `symbols` gains `name`, `start_column`, `end_column`, `export_type`, and `modifiers`. `analysis_run_id` becomes required, and the unique key adds `start_column`.
- `module_references`: every import, export, re-export, `require()`, and dynamic `import()` found in a file during a run, with its resolution (`resolved`, `unresolved`, or `external`) and the resolved file when there is one.
- `file_analyses`: the per-file outcome of each run (`analyzed`, `skipped`, `timed_out`, or `failed`), with diagnostics.
- `dependency_edges` gains a partial unique index: at most one file-level edge per run, source, target, and kind.

Migration 004 (`004_ingestion_jobs.sql`) adds `ingestion_jobs`: queued and running ingestions with their phase, progress, and outcome. At most one job per repository can be active at a time. See `docs/INGESTION.md`.

Migration 005 (`005_assistant_conversations.sql`) makes conversations usable for the repository assistant:

- `messages` gains `analysis_run_id` (the run an answer was generated from), `status` (`streaming`, `complete`, `insufficient_evidence`, `failed`, `cancelled`), `error_code` and `completed_at`; at most one answer streams per conversation.
- `message_citations`: each validated citation with its run, file (set to NULL if the file is later removed), path, line range, exact cited text, and the SHA-256 of that text and of the file. Citations stay readable and verifiable without the run's chunks. See `docs/ASSISTANT.md`.

Migration 006 (`006_code_chunk_search_vector.sql`) stores each chunk's full-text vector for assistant code search:

- `code_chunks.search_vector` (`tsvector`, NOT NULL), defined once by the function `code_chunk_search_vector(content)`.
- A `BEFORE INSERT OR UPDATE OF content` trigger fills the vector when a writer leaves it NULL, and recomputes it when content changes. Ingestion copies vectors forward for reused chunks.
- `code_chunks_analysis_run_idx` on `code_chunks (analysis_run_id)`.

The vectors are derived data: the rollback drops them without losing any source data. See `docs/ASSISTANT.md` and `docs/proposals/CHUNK_SEARCH_VECTOR.md`.

Analysis data is scoped to a run, like `code_chunks`, so every successful run is a complete snapshot. The current snapshot is the repository's latest `succeeded` run. See `docs/CODE_INTELLIGENCE.md`.

## Source retention

Repository source **is stored**. The text of every text file up to 1 MB is kept in `code_chunks`, and the explorer rebuilds it exactly. Binary files and files over 1 MB are not stored; only their metadata is.

Each successful run stores a complete copy: chunks of unchanged files are copied into the new run, so storage grows with each reanalysis. A manual retention command (`npm run prune-runs -w @codeatlas/api`, dry run by default) deletes superseded successful runs that no message or citation references; the latest successful run and every referenced run are always kept. When a later ingestion receives a complete GitHub tree without a file, that file's rows are deleted from every run, including older ones.

## Ownership

Ownership is represented through `users` and repository associations. Every repository-scoped query must verify the requesting user has access.
