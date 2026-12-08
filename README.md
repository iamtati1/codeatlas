# CodeAtlas

**A local-first workspace for understanding unfamiliar codebases.** Point CodeAtlas at a public GitHub repository and it builds a browsable, searchable map of the code: files, symbols, imports, dependency graphs and an architecture summary. An optional assistant answers questions **only from the repository's own code**, and every claim cites the exact file and lines it came from.

![CodeAtlas code explorer showing ingestion-runner.ts from the CodeAtlas repository](docs/images/code-explorer.png)

*CodeAtlas analyzing its own repository ([`iamtati1/codeatlas`](https://github.com/iamtati1/codeatlas)): 237 files, 1,196 symbols and 466 file-to-file dependencies.*

## The problem

Joining a new codebase means asking the same questions over and over. Where is this defined? What depends on this file? How is the project organized? How does a feature actually work? Answering them means grepping, opening dozens of files and building a mental model by hand. General-purpose AI chat helps, but it often answers confidently without showing where the answer came from.

## What CodeAtlas does

- **Static analysis instead of guessing.** CodeAtlas parses JavaScript and TypeScript into syntax trees with [tree-sitter](https://tree-sitter.github.io/), extracts declarations and imports, and resolves imports to real files. The structure it shows is computed from the code.
- **One consistent snapshot.** Each successful ingestion becomes the repository's current snapshot, tied to a commit SHA. Every page (code, symbols, dependencies, architecture, assistant) reads the same snapshot.
- **Grounded answers.** The assistant retrieves evidence itself, refuses when the evidence is weak, and only cites excerpts it actually sent to the model. Citations are validated on the server and open the cited lines.
- **Local-first.** The API binds to `127.0.0.1`, repository code is never executed, and nothing leaves your machine unless you turn on the optional OpenAI integration.

## Screenshots

All screenshots show the real application running against the public [`iamtati1/codeatlas`](https://github.com/iamtati1/codeatlas) repository, ingested from GitHub (8 December 2026).

**Dependency graph**: search for any file, or pick a suggested one, and see what imports it (left) and what it imports (right). Dashed lines are type-only imports; click any file to move the graph to it.

![Dependency graph for ingestion-runner.ts](docs/images/dependency-graph.png)

| | |
|---|---|
| **Dependency graph of a large repository**: 183 connected files is more than CodeAtlas draws at once, so it explains why and offers file search and the most connected files<br>![Dependency graph start view](docs/images/dependency-graph-explore.png) | **Workspace overview**<br>![Workspace overview dashboard](docs/images/dashboard.png) |
| **Symbol search**: 49 symbols matching `ingest`, each with its kind, file, line and signature<br>![Symbol search results](docs/images/symbol-search.png) | **Architecture overview**: analysis outcomes, languages and symbol kinds for the snapshot<br>![Architecture overview](docs/images/architecture-overview.png) |

**AI assistant**: a live OpenAI answer (`gpt-5.4-mini`) to "How are citations validated?", with numbered citations and the cited sources below it. Each source links to the exact lines in the code explorer.

![AI assistant answer with citations](docs/images/ai-assistant.png)

## Features

| Area | What it does | Details |
|---|---|---|
| **Repository indexing** | Add a public repository by `owner/name` or GitHub URL. Ingestion runs as a background job with live progress, survives restarts, and reuses unchanged files on re-ingest. Each successful ingestion becomes the repository's current **snapshot**; a failed one keeps the previous snapshot. | [`docs/INGESTION.md`](docs/INGESTION.md), [`docs/CODE_INTELLIGENCE.md`](docs/CODE_INTELLIGENCE.md) |
| **Code explorer** | Browse folders, read source with line numbers and linkable lines, and see each file's symbols, imports and analysis outcome. Source is always shown as text, never rendered. | [`docs/EXPLORER.md`](docs/EXPLORER.md) |
| **Symbol search** | Search every function, class, interface, type, variable, method and enum in the snapshot by name (case-insensitive substring of the qualified name, e.g. `Router.handle`) and kind. | [`docs/EXPLORER.md`](docs/EXPLORER.md) |
| **Dependency graph** | A primary destination in the sidebar. Search any connected file and see its graph: what imports it, what it imports, type-only imports and cycles, with lists alongside and click-through to related files. Repositories with up to 150 connected files also get a layered drawing of the whole graph; larger ones start from file search and the most connected files. External and unresolved imports and import cycles are listed too. | [`docs/DEPENDENCIES.md`](docs/DEPENDENCIES.md) |
| **Architecture overview** | File outcomes, languages, symbol kinds, dependency totals, most-imported files, cycles and analysis health for the snapshot. | [`docs/ARCHITECTURE_OVERVIEW.md`](docs/ARCHITECTURE_OVERVIEW.md) |
| **Assistant** | Ask a question about the repository. CodeAtlas retrieves the relevant code itself, then (only if the evidence is sufficient) asks the AI provider to answer from that evidence. Answers stream in, and citations open the exact cited lines. Off by default. | [`docs/ASSISTANT.md`](docs/ASSISTANT.md) |

## Architecture

```text
 Browser (React + Vite)                 API (Node.js + Express)                    PostgreSQL
 ─────────────────────                 ───────────────────────                    ──────────
 Repositories ── POST ingestion ──▶   routes ──▶ ingestion_jobs (queue) ──────▶  ingestion_jobs
 Code / Symbols / Dependency graph     │                                          repositories
 Architecture / Assistant ◀── JSON ──  │  background runner (same process)        repository_files
        ▲                              │    1. GitHub REST: repo, branch, tree    analysis_runs (snapshots)
        │                              │    2. download blobs (unchanged = reuse) file_analyses
        │  SSE (streamed answer)       │    3. chunk text, parse with tree-sitter code_chunks (+ tsvector)
        └──────────────────────────────┤    4. symbols + imports, resolve imports symbols
                                       │    5. persist, mark run succeeded       module_references
                                       │                                          dependency_edges
                                       └─ assistant: retrieve ▶ check ▶ prompt ▶  conversations, messages,
                                          provider (OpenAI, optional) ▶ validate   message_citations
                                          citations
```

- **`apps/api`**: Express API, ingestion runner, analysis, retrieval and the optional AI provider. Configuration is validated at startup; request bodies are validated with zod.
- **`apps/web`**: React 18 single-page app (Vite, React Router).
- **`db/migrations`**: plain SQL migrations (001–006), applied by a small tracked runner.

More in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md).

### Ingestion pipeline

1. **Queue.** `POST /api/v1/repositories/ingestions` validates the name and inserts a job. A second request for the same repository while one is running returns `409`.
2. **Claim.** A background runner in the API process claims queued jobs with `SELECT … FOR UPDATE SKIP LOCKED`, records progress (phase and file counts) that the UI polls, and recovers jobs interrupted by a crash or restart.
3. **Fetch.** Through the GitHub REST API, CodeAtlas reads the repository, its default branch and the recursive file tree, then downloads each file's blob. **It never clones or executes anything.** Rate-limit responses are retried with bounded waits.
4. **Filter and store.** Binary files and files over 1 MB are recorded but not stored; generated, minified and whitespace-only files are skipped by the analyzer. Text files are stored in 100-line chunks with a PostgreSQL full-text vector for retrieval.
5. **Analyze.** JavaScript and TypeScript files are parsed with tree-sitter (below). Other files can be browsed but are not analyzed.
6. **Resolve.** Relative imports are resolved to repository files (extensions, `index` files, TypeScript's `.js`→`.ts` convention), producing file-to-file `imports` edges. Bare specifiers such as `pg` are recorded as external packages.
7. **Commit the snapshot.** Everything is written against a new `analysis_runs` row, which becomes the repository's current snapshot only when the run succeeds.

**Re-ingestion.** Each file's GitHub blob SHA is compared with the previous snapshot. Unchanged files are not downloaded or parsed again: their chunks, symbols and analysis outcomes are copied forward, as long as the analyzer version is unchanged.

### Tree-sitter and AST-based analysis

[tree-sitter](https://tree-sitter.github.io/) is an incremental parser that turns source into a concrete syntax tree. CodeAtlas runs it in Node through `web-tree-sitter` (WebAssembly), with the JavaScript, TypeScript and TSX grammars. It walks the tree to extract:

- **Symbols:** functions, classes, methods, interfaces, type aliases, enums, variables and modules (TypeScript namespaces), with their qualified names (e.g. `IngestionInProgressError.constructor`), line and column ranges, signatures, export type and modifiers.
- **Module references:** static `import`, `export … from`, `require()` and dynamic `import()`, with their bindings, positions and whether they are type-only.

Each file gets a recorded outcome (`analyzed`, `skipped`, `failed` or `timed_out`), so the Architecture tab can explain exactly what was and wasn't analyzed. See [`docs/ANALYSIS.md`](docs/ANALYSIS.md).

### Persistence

PostgreSQL holds everything, scoped by analysis run, so a snapshot is internally consistent and old runs can be pruned (`npm run prune-runs -w @codeatlas/api`). Repository ownership is checked on every query. Full-text search uses stored, identifier-aware `tsvector` columns (migration 006). See [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md).

### How the assistant stays grounded

1. **Retrieval is deterministic and local.** CodeAtlas searches the snapshot's symbols, code (PostgreSQL full-text search over the stored vectors), dependencies and documentation. **There are no embeddings and no vector database.**
2. **Insufficient evidence stops the answer.** If nothing in the code matches well enough, or most of the question's words don't appear in the matching code, CodeAtlas says so and the AI provider is never called.
3. **The model sees only evidence.** It gets the question, the retrieved excerpts (each with a random marker) and a few earlier turns. It has no tools and cannot read other files.
4. **Citations are checked on the server.** Only markers for evidence CodeAtlas actually sent become citations. Each citation stores the cited text and its hash, is pinned to the analysis run, and is flagged when a newer analysis changes the cited code.

See [`docs/ASSISTANT.md`](docs/ASSISTANT.md).

## Verification status

**Real GitHub ingestion: verified (8 December 2026).** The public [`iamtati1/codeatlas`](https://github.com/iamtati1/codeatlas) repository was ingested through the web app, with a read-only `GITHUB_TOKEN` and no fixtures or mocks:

| Measure | Result |
|---|---|
| Commit analyzed | `9aef8f5` (default branch) |
| Files in tree / downloaded | 237 / 235 (1 binary, 2 over 1 MB) |
| Files analyzed | 192 (147 TypeScript, 43 TSX, 2 JavaScript); 42 skipped as unsupported languages; 0 failed |
| Symbols extracted | 1,196 |
| Module references | 788: 472 resolved, 303 external, 1 unresolved (a deliberate test fixture) |
| Dependency edges | 466 file-to-file, 0 cycles |
| Code chunks | 502 |
| First ingestion | 57.7 s |
| Re-ingestion of the same commit | about 1 s, 0 files downloaded, identical counts |

The counts shown in the UI matched direct SQL queries, and the snapshot survived an API restart.

**AI assistant with live OpenAI: verified (8 December 2026).** With `CODEATLAS_AI_PROVIDER=openai` and the default model `gpt-5.4-mini`, four questions about this repository were answered live:

| Question | Streamed chunks | Citations | Citations valid |
|---|---|---|---|
| How does CodeAtlas ingest a GitHub repository and analyze its source code? | 404 | 7 | 7 / 7 |
| How does CodeAtlas extract symbols and resolve module dependencies? | 508 | 8 | 8 / 8 |
| How does the AI assistant retrieve code context and generate source citations? | 637 | 11 | 11 / 11 |
| How are citations validated? (asked in the web UI) | streamed in place | 6 | opened at the cited line |

"Valid" means the cited path exists in the snapshot, the line range is in the file, and the cited text matches the stored file byte for byte (and its SHA-256). No citations were rejected. When the evidence didn't contain an implementation, the answers said so instead of guessing (for example, "the actual ingestion implementation is not included in the evidence"). An off-topic question ("What is the capital of France?") was refused locally without calling OpenAI, and a provider failure (an account with no credit, HTTP 429) was saved as a failed answer and shown as an error without breaking the conversation. Retrieval, citation validation and stale-citation handling are also covered by integration tests with a fake provider and mocked OpenAI HTTP.

## Tech stack

| Layer | Technology |
|---|---|
| Web | React 18, TypeScript, Vite, React Router |
| API | Node.js 24, Express, zod, `pg` |
| Analysis | tree-sitter via `web-tree-sitter` (JavaScript, TypeScript, TSX grammars) |
| Data | PostgreSQL 16 (full-text search, advisory locks, `pgcrypto`) |
| Integrations | GitHub REST API (Octokit); OpenAI SDK (optional) |
| Testing | Vitest, Testing Library, PostgreSQL integration suites; GitHub Actions CI |

## Requirements

- Node.js 24+ and npm 10+
- PostgreSQL 16+ (with permission to create the `pgcrypto` extension)
- Optional: a GitHub token. **Strongly recommended:** ingestion makes about one GitHub request per file, and without a token GitHub allows 60 requests per hour (5,000 with one).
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
| `CODEATLAS_DEV_USER_EMAIL` | Any email, e.g. `you@example.com`. With `NODE_ENV=development` and `AUTH_MODE=development`, this is the single local user. It is **not** authentication (see [`docs/INGESTION.md`](docs/INGESTION.md)). |
| `GITHUB_TOKEN` | Recommended. A fine-grained, read-only token for public repositories. |

Create the database and apply the migrations. A database migrated by hand before the runner existed must be adopted first, not migrated again (see [Database migrations](#database-migrations)).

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

Open the web app, go to **Repositories**, and enter a repository as `owner/name` or a GitHub URL (for example `iamtati1/codeatlas`). For a full walkthrough, see [`docs/DEMO.md`](docs/DEMO.md).

## Optional: AI answers with OpenAI

AI is **disabled by default** (`CODEATLAS_AI_PROVIDER=disabled`). With AI disabled, everything else works, the Assistant tab explains that answers are off, and saved conversations stay readable.

To enable it, set these in `.env` and restart the API:

```bash
CODEATLAS_AI_PROVIDER=openai
OPENAI_API_KEY=<your key>
OPENAI_MODEL=            # optional; defaults to gpt-5.4-mini
```

The API refuses to start if `openai` is selected without a key. The key stays on the server and is never logged or sent to the browser. **When AI is enabled, the retrieved code excerpts for each answerable question are sent to OpenAI.** See "Enabling OpenAI" in [`docs/ASSISTANT.md`](docs/ASSISTANT.md).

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

Current totals (8 December 2026): **522 API tests** (39 files, including the PostgreSQL suites) and **109 web tests** (19 files), all passing; `npm audit` reports 0 vulnerabilities.

## Production build

```bash
VITE_API_URL=http://localhost:4000 npm run build
npm start
```

- `npm run build` compiles the API to `apps/api/dist` and the web app to `apps/web/dist`.
- `npm start` runs the compiled API (`node dist/server.js` in `apps/api`). It reads `.env` from the repository root, validates the configuration and exits with a clear message if something is missing or invalid, and shuts down gracefully on `SIGINT`/`SIGTERM`. It does **not** apply migrations. Start it through npm as shown: running `node` directly from another folder does not find `.env`.
- **Web:** `apps/web/dist` is a static single-page app. `VITE_API_URL` is fixed at build time (default `http://localhost:4000`). Serve the folder with any static file server that falls back to `index.html` for unknown paths, or locally with `npm run preview -w @codeatlas/web` (Vite's preview server, http://localhost:4173).
- **CORS:** set `WEB_ORIGIN` in `.env` to the exact origin the web app is served from (default `http://localhost:5173`; use `http://localhost:4173` for the preview server).

**There is no production authentication.** Repository routes need the development identity, which works only with `NODE_ENV=development`; with `NODE_ENV=production` they return `401`. The production build is therefore for running CodeAtlas locally for one user, not for hosting it, with one exception: the password-protected demo mode below. Listening beyond localhost needs `CODEATLAS_ALLOW_NETWORK=true` and `CODEATLAS_ALLOWED_HOSTS` (see [`docs/INGESTION.md`](docs/INGESTION.md#network-binding)).

## Hosted demo (Render)

CodeAtlas runs as a **public, read-only portfolio demo** on Render's free plan, deployed from [`render.yaml`](render.yaml). Anyone can open it and explore the analyzed `iamtati1/codeatlas` repository without a password: code explorer, symbol search, dependency graph and architecture overview. The setup is in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md). In short:

- **One web service** serves the API, the ingestion runner and the built web app on one origin, backed by a managed PostgreSQL database. The build runs the migrations.
- **Public mode** (`AUTH_MODE=public`):
  - Reading the analyzed repository (`GET`) is open to everyone.
  - Every write is refused with `403` unless the owner signs in at `/owner`. That covers ingestion and any other method on any API route, including routes added later.
  - Assistant conversations are owner-only: visitors can't list, read or create them, and AI answers are off for visitors, so anonymous traffic can't reach OpenAI.
  - The API is rate limited per IP, and ingestion is limited to `iamtati1/codeatlas`.
  - A fresh database ingests `iamtati1/codeatlas` by itself.
  - These rules are enforced on the server and covered by tests, including on PostgreSQL. This is still **not** per-user authentication: there is one demo user and an owner password.
- **Password mode** (`AUTH_MODE=demo`): puts everything behind a shared password instead.
- **Free-plan limits:** the service sleeps after 15 idle minutes (about a minute to wake), and Render deletes a free database after 30 days, after which the demo re-ingests itself on a new one.

The deployed URL will be added here once the public deployment has been tested.

## Database migrations

SQL migrations live in `db/migrations/` (001–006). A runner applies them in order, one transaction each, and records them in a `schema_migrations` table, with an advisory lock against concurrent runs. It never runs on API startup. Stop the API before migrating.

- `npm run migrate -w @codeatlas/api -- status`: what is applied and pending
- `npm run migrate -w @codeatlas/api -- plan`: what `up` would do, without changing anything
- `npm run migrate -w @codeatlas/api -- up`: apply pending migrations
- `npm run migrate -w @codeatlas/api -- adopt --through <NNN> [--confirm]`: verify a database migrated by hand with `psql` through migration NNN, then record it without re-running anything

See [`docs/MIGRATIONS.md`](docs/MIGRATIONS.md) for adopting an existing database, failed migrations and manual rollbacks. `codeatlas_dev` needs a specific sequence there, because it has 001, 002 and 006 but not 003–005. Rollback scripts for 003–006 are in `db/migrations/rollback/` and are never run automatically. Each migration's header explains what it changes; [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md) describes the schema.

## Demo walkthrough

A 5–7 minute walkthrough, with the expected results at each step, is in [`docs/DEMO.md`](docs/DEMO.md). In short:

1. **Repositories** → enter `iamtati1/codeatlas` → **Ingest**, and watch the job's progress.
2. **Code**: open `apps/api/src/services/ingestion-runner.ts`; click a line number to get a shareable link.
3. **Symbols**: search `ingest`, then open a result at its definition.
4. **Dependency graph** (sidebar or repository tab): search `ingestion-runner` and press Enter to see its importers and imports; click a file to follow the graph; toggle type-only imports.
5. **Architecture**: analysis outcomes, languages, symbol kinds, most-imported files and cycles.
6. **Assistant** (with OpenAI enabled): ask a question, open a citation, then ask something the code can't answer to see the insufficient-evidence reply.

## Known limitations

- **JavaScript and TypeScript only** are analyzed. Other text files can be browsed and read but are not analyzed.
- **Public GitHub repositories only.** No GitHub OAuth/App connection and no private repositories.
- **No production authentication** (see above). The hosted demo is public and read-only, with an owner password for writes and in-memory rate limits; there are no per-person accounts and no observability.
- **Retrieval is lexical and structural.** There are no embeddings, so questions work best when they use words that appear in the code or docs (for example function names); otherwise the assistant reports insufficient evidence. The evidence check is word-based: it refuses questions whose words barely appear in the matching code, but it cannot recognize an off-topic question whose words do appear (on this repository, "How is the weather today?" matches CodeAtlas's own tests).
- **One AI provider** (OpenAI), off by default. Answer quality depends on the model and on retrieval.
- **Large repositories:** the whole-repository graph is drawn only for up to 150 connected files (the API returns it for up to 500 files and 2,000 edges); larger repositories are explored one file at a time through file search, per-file graphs and the most connected files. Without `GITHUB_TOKEN`, ingestion of anything over about 50 files can hit GitHub's rate limit.
- **Migrations run only on command.** The API never migrates on startup, and rollbacks are manual `psql` scripts ([`docs/MIGRATIONS.md`](docs/MIGRATIONS.md)).

## Future improvements

In rough order of value (see [`docs/ROADMAP.md`](docs/ROADMAP.md)):

- Production authentication and a GitHub OAuth/App connection, then private repositories.
- Observability and API rate limiting.
- Path exploration between two files in the dependency graph.
- Analysis for languages beyond JavaScript and TypeScript.
- Embeddings for retrieval, only if measured recall shows lexical retrieval is not enough.
- Automated tests against a live model.

## Documentation

| Document | Covers |
|---|---|
| [`docs/DEMO.md`](docs/DEMO.md) | Step-by-step demo walkthrough |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | System design and domain boundaries |
| [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md) | Database schema |
| [`docs/INGESTION.md`](docs/INGESTION.md) | Ingestion jobs, development identity, GitHub limits, network binding |
| [`docs/CODE_INTELLIGENCE.md`](docs/CODE_INTELLIGENCE.md), [`docs/ANALYSIS.md`](docs/ANALYSIS.md) | Analysis, persistence and dependency resolution |
| [`docs/EXPLORER.md`](docs/EXPLORER.md) | Code explorer and symbol search |
| [`docs/DEPENDENCIES.md`](docs/DEPENDENCIES.md) | Dependency views and cycles |
| [`docs/ARCHITECTURE_OVERVIEW.md`](docs/ARCHITECTURE_OVERVIEW.md) | Architecture tab |
| [`docs/ASSISTANT.md`](docs/ASSISTANT.md) | Assistant, retrieval, citations, OpenAI |
| [`docs/MIGRATIONS.md`](docs/MIGRATIONS.md) | Migration runner, adoption, rollbacks |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) | Render deployment, public read-only mode, limits, troubleshooting |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | What is done and what could come next |

## Security principles

- Repository code is never executed. Repository content and AI output are treated as untrusted and rendered as text.
- Every API request checks repository ownership.
- Secrets (`GITHUB_TOKEN`, `OPENAI_API_KEY`) stay server-side and out of logs, responses and the browser bundle.
- The API binds to localhost, accepts only known `Host` names (DNS-rebinding protection), and sends strict security headers.
