# Data model

The initial SQL migration defines these entities:

- `users`: application identity.
- `github_accounts`: GitHub identity and encrypted token reference (never raw token).
- `repositories`: connected repository metadata and indexing status.
- `repository_files`: indexed file metadata and content hash; raw source retention is intentionally not enabled by default.
- `analysis_runs`: repeatable analysis jobs and their lifecycle.
- `symbols`: functions/classes/types discovered by parsers.
- `dependency_edges`: directed relationships between files or symbols.
- `code_chunks`: bounded source excerpts and metadata for later retrieval.
- `conversations` and `messages`: repository-scoped assistant conversations and cited responses.

Migration 003 (`003_persistent_code_intelligence.sql`) adds persisted code intelligence:

- `symbols` gains `name`, `start_column`, `end_column`, `export_type`, and `modifiers`. `analysis_run_id` becomes required, and the unique key adds `start_column`.
- `module_references`: every import, export, re-export, `require()`, and dynamic `import()` found in a file during a run, with its resolution (`resolved`, `unresolved`, or `external`) and the resolved file when there is one.
- `file_analyses`: the per-file outcome of each run (`analyzed`, `skipped`, `timed_out`, or `failed`), with diagnostics.
- `dependency_edges` gains a partial unique index: at most one file-level edge per run, source, target, and kind.

Analysis data is scoped to a run, like `code_chunks`, so every successful run is a complete snapshot. The current snapshot is the repository's latest `succeeded` run. See `docs/CODE_INTELLIGENCE.md`.

Ownership is represented through `users` and repository associations. Every repository-scoped query must verify the requesting user has access.
