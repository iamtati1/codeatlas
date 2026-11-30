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

Ownership is represented through `users` and repository associations. Every repository-scoped query must verify the requesting user has access.
