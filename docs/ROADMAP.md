# Roadmap

`[x]` done · `[~]` partly done (the note says what remains) · `[ ]` planned

The work delivered as **Milestone 3: Persistent Code Intelligence** (Phases 1–4, below) covers items from M2 and M3 of this roadmap.

## Delivered: Milestone 3 — Persistent Code Intelligence
- [x] Phase 1 — Ingestion foundation: background ingestion jobs with progress, restart recovery, graceful shutdown, and a development identity seam (`docs/INGESTION.md`)
- [x] Phase 2 — Repository explorer and repository-wide symbol search (`docs/EXPLORER.md`)
- [x] Phase 3 — Dependency visualization: file neighborhoods, repository graph, cycles (`docs/DEPENDENCIES.md`)
- [x] Phase 4 — Architecture overview (`docs/ARCHITECTURE_OVERVIEW.md`)

## Delivered: Milestone 4 — Local-first repository Q&A (`docs/ASSISTANT.md`)
- [x] Local-first defaults: localhost binding, validated configuration, AI disabled unless configured
- [x] Optional GitHub token and bounded rate-limit handling
- [x] Hybrid lexical and structural retrieval with symbol-aware spans
- [x] Snapshot-bound conversations and citations (migration 005), staleness, run retention
- [x] Provider interface, fake provider, streaming API and Assistant tab

## In progress: Milestone 5 — Hardening and polish
- [x] Phase 1 — Local security: Host-name allowlist (DNS rebinding), security headers, bounded error logs, explorer statement timeout, localhost web dev server, pinned build tools and CI audit (`docs/INGESTION.md#network-binding`)
- [x] Phase 2 — Reliability, performance and usability: pool error handling, final-status retries, a lost-wake fix in the runner, 413/415 body errors, batched ingestion writes, a full-text pre-filter (since replaced by stored vectors), and dashboard, navigation and search feedback improvements.
- [x] Stored code-search vectors (migration 006): assistant code search reads a stored vector per chunk instead of building one per question (`docs/proposals/CHUNK_SEARCH_VECTOR.md`)
- [x] OpenAI provider: optional, off by default, streamed and grounded in retrieved evidence with server-validated citations (`docs/ASSISTANT.md#enabling-openai`)

Not part of Milestone 4: a real AI provider adapter. OpenAI was added in Milestone 5 and stays disabled unless configured (see `docs/ASSISTANT.md`).

## M1 — Foundation
- [x] Workspace scaffold and dark dashboard shell
- [x] Initial API health endpoint
- [x] Initial relational schema
- [x] Architecture and data model documentation
- [x] Create GitHub repository and push initial commit
- [x] Add automated tests and CI

## M2 — Repository ingestion
- [ ] GitHub App/OAuth connection (public repositories are fetched through the unauthenticated GitHub API)
- [~] Repository selection and permission checks: public repositories are added by `owner/name` or GitHub URL, and every API route checks repository ownership. Private repositories and GitHub permission checks are not implemented.
- [x] Safe file enumeration and filtering (size limit, binary detection; generated and minified files are skipped by the analyzer)
- [x] Snapshot/version tracking (analysis runs; the latest successful run is the current snapshot)

## M3 — Static analysis and graph
- [x] TypeScript/JavaScript parser (tree-sitter; the only analyzed languages)
- [x] File and symbol extraction
- [x] Import/export resolution
- [~] Interactive graph with filters and path exploration: focused file neighborhoods, a type-only filter, cycle detection, and a layered graph for small repositories are done. Path exploration between two files is not.

## M4 — AI code assistant
- [x] Chunking and retrieval: deterministic lexical and structural retrieval with symbol-aware spans over the stored 100-line chunks
- [ ] Embeddings and vector search (deliberately deferred; only if measured recall needs it)
- [~] Grounded responses with file/line citations: citations are validated on the server and snapshot-bound; OpenAI is the real provider
- [~] Prompt-injection and data isolation tests: prompt boundary, marker spoofing and conversation isolation are tested with a fake provider and mocked OpenAI HTTP; no automated tests against a live model

## M5 — Production readiness
- [~] Observability, rate limits, background jobs: background ingestion jobs are done. Observability and rate limiting are not.
- [ ] Security review, performance, accessibility
- [ ] End-to-end tests and deployment
- [ ] Production authentication (only a development identity seam exists)
