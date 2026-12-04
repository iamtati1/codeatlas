# CodeAtlas

AI-powered code intelligence for understanding unfamiliar repositories.

## Status
Milestone 3, **Persistent Code Intelligence**, is complete (Phases 1–4). CodeAtlas can:

- **Ingest** a public GitHub repository as a background job, with progress reporting, restart recovery, and graceful shutdown. Each successful ingestion produces an analysis snapshot; a failed or interrupted reanalysis keeps the previous snapshot. See `docs/INGESTION.md`.
- **Explore** the latest snapshot: browse folders, read source with line links, and see each file's symbols and imports. See `docs/EXPLORER.md`.
- **Search symbols** across the repository by name and kind.
- **Visualize dependencies**: a file's importers and imports, the repository graph (drawn for small repositories), and import cycles. See `docs/DEPENDENCIES.md`.
- **Summarize the architecture**: file outcomes, languages, symbol kinds, dependency totals, cycles, and analysis health. See `docs/ARCHITECTURE_OVERVIEW.md`.

Milestone 4, **local-first repository Q&A**, adds the assistant pipeline (`docs/ASSISTANT.md`): deterministic hybrid retrieval (symbols, identifier-aware full-text search, dependencies, documentation), answers pinned to one analysis run, server-validated citations that store the exact cited text and its hash, stale-answer detection, run retention, streaming, and the Assistant tab. **AI is disabled by default.** OpenAI can be enabled with `CODEATLAS_AI_PROVIDER=openai` and `OPENAI_API_KEY` (see "Enabling OpenAI" in `docs/ASSISTANT.md`); with AI off, saved conversations stay readable.

Current limitations:

- **JavaScript and TypeScript only.** They are the only analyzed languages, detected by file extension. Other files are listed in the explorer, and text files up to 1 MB can be read there, but they are not analyzed.
- **No production authentication.** Local use relies on a development identity seam that is explicitly not authentication (`docs/INGESTION.md`). GitHub OAuth/App connection is not implemented.
- **Local-first.** The API listens on `127.0.0.1` unless network access is explicitly enabled (`docs/INGESTION.md#network-binding`).
- **Public repositories only.** An optional server-side `GITHUB_TOKEN` raises GitHub's limit from 60 to 5,000 requests per hour; without it, larger repositories can fail partway through ingestion. Rate-limit waits are bounded.
- **One AI provider, off by default.** OpenAI is the only provider. Enabling it sends the retrieved source excerpts for each answerable question to OpenAI. There are no embeddings or vector search; retrieval is lexical and structural.
- **Dashboard placeholder.** The home dashboard's workspace summary is not connected to real data; per-repository data lives under Repositories.

## Stack
- Frontend: React 18, TypeScript, Vite, React Router, plain CSS
- API: Node.js, Express, TypeScript, zod
- Analysis: tree-sitter (`web-tree-sitter`) grammars for JavaScript and TypeScript, run statically; repository code is never executed
- Database: PostgreSQL (SQL-first migrations)
- Tests: Vitest, Testing Library (jsdom), PostgreSQL integration suites in CI
- AI: optional OpenAI provider (official `openai` SDK), off by default
- Later milestones: GitHub OAuth/App integration

## Requirements
- Node.js 24+
- npm 10+
- PostgreSQL 16+

## Getting started
1. Copy `.env.example` to `.env`.
2. Set `DATABASE_URL` to your local PostgreSQL connection string.
3. Run `npm install`.
4. Apply the migrations in order: `for f in db/migrations/0*.sql; do psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"; done` (on an existing database, apply only the ones not yet applied; see `docs/CODE_INTELLIGENCE.md`)
5. To ingest repositories locally, enable the development identity seam (not authentication) described in `docs/INGESTION.md`.
6. Run both apps: `npm run dev`

Frontend: http://localhost:5173  
API health: http://localhost:4000/api/health

## Workspace commands
- `npm run dev` — run frontend and API
- `npm run build` — build both workspaces
- `npm run typecheck` — type-check both workspaces
- `npm test` — run API and web tests (set `TEST_DATABASE_URL` to include the PostgreSQL suites)

## Architecture
See `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md`, `docs/ANALYSIS.md`, `docs/CODE_INTELLIGENCE.md`, `docs/INGESTION.md`, `docs/EXPLORER.md`, `docs/DEPENDENCIES.md`, `docs/ARCHITECTURE_OVERVIEW.md`, `docs/ASSISTANT.md`, and `docs/ROADMAP.md`.

## Security principles
- Never store GitHub access tokens in plaintext.
- Request least-privilege repository permissions.
- Do not execute repository code during analysis.
- Treat repository contents and AI-retrieved text as untrusted input.
- Enforce repository ownership/authorization on every API request.
- Keep secrets server-side and out of logs.
- Bind to localhost and accept only known `Host` names by default (see `docs/INGESTION.md#network-binding`).
