# Roadmap

## Done (the MVP)

**Foundation**
- Monorepo (API and web), PostgreSQL schema with SQL migrations, CI running the dependency audit, typecheck, tests against PostgreSQL and the production build.

**Repository ingestion and analysis** (`docs/INGESTION.md`, `docs/CODE_INTELLIGENCE.md`)
- Public repositories added by `owner/name` or GitHub URL, with ownership checks on every route.
- Background ingestion jobs with progress, restart recovery, graceful shutdown and bounded GitHub rate-limit handling; optional `GITHUB_TOKEN`.
- Safe file filtering (size limit, binary detection, generated and minified files skipped), per-run snapshots, reuse of unchanged files.
- Static TypeScript/JavaScript analysis with tree-sitter: symbols, imports and import resolution.

**Exploring a repository**
- Code explorer and repository-wide symbol search (`docs/EXPLORER.md`).
- Dependencies: file neighborhoods, a type-only filter, cycle detection, and a layered graph for repositories up to 500 files and 2,000 edges (`docs/DEPENDENCIES.md`).
- Architecture overview (`docs/ARCHITECTURE_OVERVIEW.md`).

**Assistant** (`docs/ASSISTANT.md`)
- Deterministic lexical and structural retrieval over stored full-text vectors (migration 006), with symbol-aware spans and an insufficient-evidence check that skips the model.
- Streaming answers with server-validated citations, pinned to one analysis run, with stale-citation detection and run retention.
- Optional OpenAI provider (off by default) behind a provider interface; a fake provider and mocked OpenAI HTTP for tests.

**Hardening**
- Local-first defaults: localhost binding, `Host` allowlist (DNS rebinding), security headers, validated configuration, bounded error logs, query timeouts.
- Reliability fixes: database pool errors, runner wake and stop races, retried final job status, batched ingestion writes.
- Production build: `npm run build`, then `npm start` for the API and any static server for the web app (see `README.md`).
- Migration runner (`docs/MIGRATIONS.md`): tracked, ordered, one transaction per migration, advisory-locked, with status, dry run, and explicit, verified adoption of databases migrated by hand.

## Possible next steps

Not committed; in rough order of value for a hosted product:

- Production authentication and GitHub OAuth/App connection (needed before any hosted or multi-user deployment), then private repositories.
- Observability and API rate limiting.
- Path exploration between two files in the dependency graph.
- Analysis for languages beyond JavaScript and TypeScript.
- Embeddings for retrieval, only if measured recall shows lexical retrieval is not enough.
- Automated tests against a live model (today: fake provider and mocked OpenAI only).
