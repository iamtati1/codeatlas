# CodeAtlas

AI-powered code intelligence for understanding unfamiliar repositories.

## Status
Milestone 1 foundation scaffold. The dashboard currently uses clearly labeled sample data; repository ingestion, authentication, graph analysis, and AI retrieval are not implemented yet.

## Stack
- Frontend: React, TypeScript, Vite, Tailwind CSS
- API: Node.js, Express, TypeScript
- Database: PostgreSQL (SQL-first migrations)
- Later milestones: GitHub OAuth/App integration, AST parsing, graph analysis, retrieval-augmented generation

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
See `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md`, `docs/ANALYSIS.md`, `docs/CODE_INTELLIGENCE.md`, `docs/INGESTION.md`, `docs/EXPLORER.md`, `docs/DEPENDENCIES.md`, `docs/ARCHITECTURE_OVERVIEW.md`, and `docs/ROADMAP.md`.

## Security principles
- Never store GitHub access tokens in plaintext.
- Request least-privilege repository permissions.
- Do not execute repository code during analysis.
- Treat repository contents and AI-retrieved text as untrusted input.
- Enforce repository ownership/authorization on every API request.
- Keep secrets server-side and out of logs.
