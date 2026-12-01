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
- `conversations` and `messages`: repository-scoped assistant conversations and cited responses. *Reserved for the AI assistant; not used yet.*

Migration 003 (`003_persistent_code_intelligence.sql`) adds persisted code intelligence:

- `symbols` gains `name`, `start_column`, `end_column`, `export_type`, and `modifiers`. `analysis_run_id` becomes required, and the unique key adds `start_column`.
- `module_references`: every import, export, re-export, `require()`, and dynamic `import()` found in a file during a run, with its resolution (`resolved`, `unresolved`, or `external`) and the resolved file when there is one.
- `file_analyses`: the per-file outcome of each run (`analyzed`, `skipped`, `timed_out`, or `failed`), with diagnostics.
- `dependency_edges` gains a partial unique index: at most one file-level edge per run, source, target, and kind.

Migration 004 (`004_ingestion_jobs.sql`) adds `ingestion_jobs`: queued and running ingestions with their phase, progress, and outcome. At most one job per repository can be active at a time. See `docs/INGESTION.md`.

Analysis data is scoped to a run, like `code_chunks`, so every successful run is a complete snapshot. The current snapshot is the repository's latest `succeeded` run. See `docs/CODE_INTELLIGENCE.md`.

## Source retention

Repository source **is stored**. The text of every text file up to 1 MB is kept in `code_chunks`, and the explorer rebuilds it exactly. Binary files and files over 1 MB are not stored; only their metadata is.

Each successful run stores a complete copy: chunks of unchanged files are copied into the new run. Analysis runs are not pruned yet, so storage grows with each reanalysis. When a later ingestion receives a complete GitHub tree without a file, that file's rows are deleted from every run, including older ones.

## Ownership

Ownership is represented through `users` and repository associations. Every repository-scoped query must verify the requesting user has access.
