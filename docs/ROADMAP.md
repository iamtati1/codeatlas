# Roadmap

`[x]` done · `[~]` partly done (the note says what remains) · `[ ]` planned

The work delivered as **Milestone 3: Persistent Code Intelligence** (Phases 1–4, below) covers items from M2 and M3 of this roadmap.

## Delivered: Milestone 3 — Persistent Code Intelligence
- [x] Phase 1 — Ingestion foundation: background ingestion jobs with progress, restart recovery, graceful shutdown, and a development identity seam (`docs/INGESTION.md`)
- [x] Phase 2 — Repository explorer and repository-wide symbol search (`docs/EXPLORER.md`)
- [x] Phase 3 — Dependency visualization: file neighborhoods, repository graph, cycles (`docs/DEPENDENCIES.md`)
- [x] Phase 4 — Architecture overview (`docs/ARCHITECTURE_OVERVIEW.md`)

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
- [~] Chunking and retrieval: source is stored as fixed 100-line chunks per analysis run. Retrieval is not implemented.
- [ ] Embeddings and vector search
- [ ] Grounded responses with file/line citations
- [ ] Prompt-injection and data isolation tests

## M5 — Production readiness
- [~] Observability, rate limits, background jobs: background ingestion jobs are done. Observability and rate limiting are not.
- [ ] Security review, performance, accessibility
- [ ] End-to-end tests and deployment
- [ ] Production authentication (only a development identity seam exists)
