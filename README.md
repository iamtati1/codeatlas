# CodeAtlas

Code intelligence for understanding unfamiliar repositories.

## Why

Reading a new codebase means answering the same questions again and again: where things are, what depends on what, and how a feature actually works. CodeAtlas ingests a public GitHub repository, analyzes it statically, and gives you a browsable, searchable map of it, plus an optional assistant that answers questions **only from the repository's own code** and cites the exact files and lines it used.

CodeAtlas is **local-first**: it runs on your machine, binds to `127.0.0.1`, and sends nothing anywhere unless you turn on the optional OpenAI integration.

## Features

| Area | What it does | Details |
|---|---|---|
| **Repository indexing** | Add a public repository by `owner/name` or GitHub URL. Ingestion runs as a background job with live progress, survives restarts, and reuses unchanged files on re-ingest. Each successful ingestion becomes the repository's current **snapshot**; a failed one keeps the previous snapshot. | `docs/INGESTION.md`, `docs/CODE_INTELLIGENCE.md` |
| **Code explorer** | Browse folders, read source with line numbers and linkable lines, and see each file's symbols, imports and analysis outcome. Source is always shown as text, never rendered. | `docs/EXPLORER.md` |
| **Symbol search** | Search every function, class, interface, type, variable, method and enum in the snapshot by name and kind. | `docs/EXPLORER.md` |
| **Dependencies** | For each file, what it imports and what imports it; external and unresolved imports; import cycles; a type-only filter; and a layered graph of the whole repository when it has at most 500 files and 2,000 edges. | `docs/DEPENDENCIES.md` |
| **Architecture overview** | File outcomes, languages, symbol kinds, dependency totals, cycles and analysis health for the snapshot. | `docs/ARCHITECTURE_OVERVIEW.md` |
| **Assistant** | Ask a question about the repository. CodeAtlas retrieves the relevant code itself, then (only if the evidence is sufficient) asks the AI provider to answer from that evidence. Answers stream in, and citations open the exact cited lines. Off by default. | `docs/ASSISTANT.md` |

### How analysis works

Ingestion downloads the repository's files through the GitHub REST API (it never clones or executes anything), stores text files up to 1 MB in 100-line chunks, and parses JavaScript and TypeScript with tree-sitter to extract symbols and imports. Imports are resolved to repository files to build the dependency graph. Everything is stored per analysis run in PostgreSQL, and every page reads one consistent snapshot.

### How the assistant stays grounded

1. **Retrieval is deterministic and local.** CodeAtlas searches the snapshot's symbols, code (PostgreSQL full-text search over stored, identifier-aware vectors), dependencies and documentation. There are no embeddings.
2. **Insufficient evidence stops the answer.** If nothing in the code matches well enough, CodeAtlas says so and the AI provider is never called.
3. **The model sees only evidence.** It gets the question, the retrieved excerpts (each with a random marker), and a few earlier turns. It has no tools and cannot read other files.
4. **Citations are checked on the server.** Only markers for evidence CodeAtlas actually sent become citations. Each citation stores the cited text and its hash, is pinned to the analysis run, and is flagged when a newer analysis changes the cited code.

## Requirements

- Node.js 24+ and npm 10+
- PostgreSQL 16+ (with permission to create the `pgcrypto` extension)
- Optional: a GitHub token. Strongly recommended: without one, GitHub allows 60 requests per hour, and ingestion makes about one request per file.
- Optional: an OpenAI API key, for AI answers

## Run locally

```bash
npm install
cp .env.example .env
```

Edit `.env` (in the repository root; the API reads it):

| Variable | Set to |
|---|---|
| `DATABASE_URL` | Your PostgreSQL database, e.g. `postgresql://localhost:5432/codeatlas` |
| `AUTH_MODE` | `development` (uncomment it) |
| `CODEATLAS_DEV_USER_EMAIL` | Any email, e.g. `you@example.com`. With `NODE_ENV=development` and `AUTH_MODE=development`, this is the single local user. It is **not** authentication (see `docs/INGESTION.md`). |
| `GITHUB_TOKEN` | Optional. A fine-grained, read-only token for public repositories. |

Create the database and apply the migrations. A database migrated by hand before the runner existed must be adopted first, not migrated again (see "Database migrations" below).

```bash
createdb codeatlas
npm run migrate -w @codeatlas/api -- up
```

Start the API and web app:

```bash
npm run dev
```

- Web: http://localhost:5173
- API health: http://localhost:4000/api/health

Open the web app, go to **Repositories**, and enter a repository as `owner/name` or a GitHub URL. For a full walkthrough, see `docs/DEMO.md`.

## Optional: AI answers with OpenAI

AI is **disabled by default** (`CODEATLAS_AI_PROVIDER=disabled`). With AI disabled, everything else works, the Assistant tab explains that answers are off, and saved conversations stay readable.

To enable it, set these in `.env` and restart the API:

```bash
CODEATLAS_AI_PROVIDER=openai
OPENAI_API_KEY=<your key>
OPENAI_MODEL=            # optional; defaults to gpt-5.4-mini
```

The API refuses to start if `openai` is selected without a key. The key stays on the server and is never logged or sent to the browser. **When AI is enabled, the retrieved code excerpts for each answerable question are sent to OpenAI.** See "Enabling OpenAI" in `docs/ASSISTANT.md`.

## Tests

```bash
npm test             # API and web tests; the PostgreSQL suites are skipped
npm run typecheck
```

The PostgreSQL integration suites need a dedicated test database. Each test file creates and drops its own schema, so the suites never touch other data:

```bash
createdb codeatlas_test
psql -d codeatlas_test -c 'CREATE EXTENSION IF NOT EXISTS pgcrypto'
TEST_DATABASE_URL=postgresql://localhost:5432/codeatlas_test REQUIRE_DATABASE_TESTS=true npm test -w @codeatlas/api -- --maxWorkers=4
npm test -w @codeatlas/web
```

`REQUIRE_DATABASE_TESTS=true` fails the run instead of skipping the database suites. CI (`.github/workflows/ci.yml`) runs the dependency audit, typecheck, all tests against PostgreSQL 16, and the production build on every push and pull request.

## Production build

```bash
VITE_API_URL=http://localhost:4000 npm run build
npm start
```

- `npm run build` compiles the API to `apps/api/dist` and the web app to `apps/web/dist`.
- `npm start` runs the compiled API (`node dist/server.js` in `apps/api`). It reads `.env` from the repository root, validates the configuration and exits with a clear message if something is missing or invalid, and shuts down gracefully on `SIGINT`/`SIGTERM`. It does **not** apply migrations. Start it through npm as shown: running `node` directly from another folder does not find `.env`.
- **Web:** `apps/web/dist` is a static single-page app. `VITE_API_URL` is fixed at build time (default `http://localhost:4000`). Serve the folder with any static file server that falls back to `index.html` for unknown paths, or locally with `npm run preview -w @codeatlas/web` (Vite's preview server, http://localhost:4173).
- **CORS:** set `WEB_ORIGIN` in `.env` to the exact origin the web app is served from (default `http://localhost:5173`; use `http://localhost:4173` for the preview server).

**There is no production authentication.** Repository routes need the development identity, which works only with `NODE_ENV=development`; with `NODE_ENV=production` they return `401`. The production build is therefore for running CodeAtlas locally for one user, not for hosting it. Listening beyond localhost needs `CODEATLAS_ALLOW_NETWORK=true` and `CODEATLAS_ALLOWED_HOSTS` (see `docs/INGESTION.md#network-binding`).

## Database migrations

SQL migrations live in `db/migrations/` (001–006). A runner applies them in order, one transaction each, and records them in a `schema_migrations` table, with an advisory lock against concurrent runs. It never runs on API startup. Stop the API before migrating.

- `npm run migrate -w @codeatlas/api -- status`: what is applied and pending
- `npm run migrate -w @codeatlas/api -- plan`: what `up` would do, without changing anything
- `npm run migrate -w @codeatlas/api -- up`: apply pending migrations
- `npm run migrate -w @codeatlas/api -- adopt --through <NNN> [--confirm]`: verify a database migrated by hand with `psql` through migration NNN, then record it without re-running anything

See `docs/MIGRATIONS.md` for adopting an existing database, failed migrations and manual rollbacks. `codeatlas_dev` needs a specific sequence there, because it has 001, 002 and 006 but not 003–005. Rollback scripts for 003–006 are in `db/migrations/rollback/` and are never run automatically. Each migration's header explains what it changes; `docs/DATA_MODEL.md` describes the schema.

## Known limitations

- **JavaScript and TypeScript only** are analyzed. Other text files can be browsed and read but are not analyzed.
- **Public GitHub repositories only.** No GitHub OAuth/App connection and no private repositories.
- **No production authentication** (see above), no hosted deployment, and no rate limiting or observability.
- **Retrieval is lexical and structural.** There are no embeddings, so questions work best when they use words that appear in the code or docs (for example function names); otherwise the assistant reports insufficient evidence.
- **One AI provider** (OpenAI), off by default. Answer quality depends on the model and on retrieval.
- **Large repositories:** the whole-repository graph is drawn only up to 500 files and 2,000 edges, and without `GITHUB_TOKEN` ingestion of anything over about 50 files can hit GitHub's rate limit.
- **Migrations run only on command.** The API never migrates on startup, and rollbacks are manual `psql` scripts (`docs/MIGRATIONS.md`).

## Documentation

| Document | Covers |
|---|---|
| `docs/DEMO.md` | Step-by-step demo walkthrough |
| `docs/ARCHITECTURE.md` | System design and domain boundaries |
| `docs/DATA_MODEL.md` | Database schema |
| `docs/INGESTION.md` | Ingestion jobs, development identity, GitHub limits, network binding |
| `docs/CODE_INTELLIGENCE.md`, `docs/ANALYSIS.md` | Analysis, persistence and dependency resolution |
| `docs/EXPLORER.md` | Code explorer and symbol search |
| `docs/DEPENDENCIES.md` | Dependency views and cycles |
| `docs/ARCHITECTURE_OVERVIEW.md` | Architecture tab |
| `docs/ASSISTANT.md` | Assistant, retrieval, citations, OpenAI |
| `docs/ROADMAP.md` | What is done and what could come next |

## Stack

React 18, TypeScript, Vite and React Router (web); Node.js, Express, zod and `pg` (API); tree-sitter via `web-tree-sitter` (analysis); PostgreSQL; the official `openai` SDK (optional AI); Vitest and Testing Library.

## Security principles

- Repository code is never executed. Repository content and AI output are treated as untrusted and rendered as text.
- Every API request checks repository ownership.
- Secrets (`GITHUB_TOKEN`, `OPENAI_API_KEY`) stay server-side and out of logs, responses and the browser bundle.
- The API binds to localhost, accepts only known `Host` names (DNS-rebinding protection), and sends strict security headers.
