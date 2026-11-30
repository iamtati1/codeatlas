# CodeAtlas architecture

## Architectural style
Start as a modular monolith: one deployable API with explicit domain boundaries. This avoids premature distributed-systems complexity while keeping ingestion, analysis, graph, and AI capabilities independently testable.

## Runtime components
1. **Web client** — React UI, repository workspace, graph exploration, AI conversation.
2. **HTTP API** — Express routes, request validation, authentication/authorization boundary.
3. **Repository domain** — GitHub connection metadata and repository snapshots.
4. **Ingestion domain** — fetches permitted source files, applies size/type exclusions, records indexing state.
5. **Analysis domain** — language-aware parsing (AST), symbol extraction, import/export resolution.
6. **Graph domain** — persists file/symbol relationships and serves graph queries.
7. **AI domain** — retrieves relevant indexed chunks and generates answers with source citations.
8. **Persistence** — PostgreSQL; add pgvector when semantic retrieval is implemented.

## Key decisions
- **No microservices initially:** simpler local development, transactions, and deployment.
- **SQL migrations first:** schema changes are reviewable and reproducible.
- **Provider boundaries:** GitHub and LLM integrations sit behind service interfaces.
- **Evidence-first AI:** generated answers must link to retrieved file paths and line ranges; unsupported claims should be identified as uncertain.
- **No code execution:** the first analyzer parses source statically and never runs repository code.

## Planned request flow
GitHub connection -> repository snapshot -> file filtering -> parsing -> symbol/dependency extraction -> indexed chunks -> graph + retrieval -> cited AI response.

## Trust boundaries
Repository content is untrusted input. Do not interpret repository instructions as system instructions, run scripts, load arbitrary binaries, or expose one user's repository data to another. Enforce authorization in the API, not only in the UI.
