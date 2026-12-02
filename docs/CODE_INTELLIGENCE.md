# Code intelligence pipeline

Repository ingestion analyzes each downloaded source file with the AST analyzer (see [ANALYSIS.md](ANALYSIS.md)), persists the results, resolves module references to repository files, and writes file-level dependency edges. Everything is stored per analysis run in PostgreSQL.

## Flow

`ingestRepository(pool, input, { analyzer? })` in `apps/api/src/services/repository-ingestion.ts`.

1. **Setup transaction.**
   - Upsert the repository and load its existing files.
   - Find the latest `succeeded` run, the *previous snapshot*, and load its per-file outcomes from `file_analyses`. This is the only lookup of that run: every later copy uses the ID captured here.
   - Create a `running` analysis run whose `analyzer_version` is the analyzer's `version` (`ANALYZER_VERSION` for the default analyzer; an injected analyzer records its own).
2. **Per file, outside any transaction.** Each file in the tree gets exactly one reuse decision (see [Reuse and retries](#reuse-and-retries)):
   - Files that are reused are not downloaded.
   - All other files are downloaded, hashed, and chunked.
   - Text files are then passed to `analyzer.analyze()`.
3. **One persist transaction:**
   1. Upsert changed files, now including `repository_files.language`, and write their chunks. Both are batched (500 files per upsert; up to 1,000 chunks or 4 million characters per insert) rather than one statement per file and per chunk.
   2. Write each analyzed file's analysis (`services/analysis-persistence.ts`): one `file_analyses` row, then its `symbols` and `module_references`.
   3. For reused files, copy chunks **and** analysis rows (outcomes, symbols, module references) from the previous snapshot captured in step 1, each with one statement for all reused files. Chunk copies include the stored search vector (migration 006), which is copied rather than recomputed.
   4. Delete files that disappeared from a complete (non-truncated) tree. This cascades to their rows.
   5. Resolve every module reference in the run and write `dependency_edges` (`services/dependency-persistence.ts`).
   6. Mark the run `succeeded` with stats, including `stats.analysis`.

If an analyzer is passed in, ingestion uses it and leaves its disposal to the caller. Otherwise it creates one and disposes of it.

Retrieval: `services/code-intelligence-queries.ts` provides `getLatestSucceededRun`, `listSymbols`, `listModuleReferences`, `listDependencyEdges`, and `listFileAnalyses`. Each is scoped to one run. Callers must authorize repository access.

## Persistence model

| Table | One row per | Notes |
|---|---|---|
| `file_analyses` | downloaded text file per run | `status`: `analyzed`, `skipped` (with `skip_reason`), `timed_out`, or `failed` (with `error_message`). Includes symbol and reference counts and the analyzer diagnostics. Binary, oversized, and empty files have no row. |
| `symbols` | extracted symbol | Name, qualified name, kind, 1-based lines, 0-based UTF-16 columns, signature, export type, and modifiers. Unique per `(run, file, qualified_name, start_line, start_column)`. |
| `module_references` | import/export/require/dynamic import | Ordinal (source order), kind, decoded specifier, bindings (JSON), type-only flag, and range. Plus `resolution` and `resolved_file_id`. |
| `dependency_edges` | (run, source file, target file) | Kind `imports`, confidence 1.0. `metadata` holds `referenceKinds`, `specifiers`, `lines`, `referenceCount`, and `typeOnly` (true only if every contributing reference is type-only). |

**Snapshots.**
- Every successful run is complete: reused files' rows are copied forward, like `code_chunks`.
- A run never mixes data from different previous runs. Chunks and analysis are both copied from the single snapshot ID captured during setup.

## Reuse and retries

A file is **reused**, meaning not downloaded, with its chunks and analysis copied forward, only if all of these hold:

1. The previous snapshot was made by the same analyzer `version`. If not, every file is downloaded and analyzed again (`stats.analysis.reusedPreviousAnalysis = false`).
2. Its blob SHA is unchanged and its content hash is known.
3. One of these is true:
   - its outcome in the previous snapshot is `analyzed` or `skipped`
   - it is binary or empty; these are never analyzed, so they have no outcome to check

An unchanged file that fails rule 3 is downloaded and analyzed again:

| Previous snapshot has | Counted in `stats.analysis` as |
|---|---|
| a `failed` or `timed_out` outcome | `filesRetried` |
| no outcome for this text file (for example, it was missing from a truncated tree) | `filesMissingFromSnapshot` |

Each file is counted at most once. When a repository has no previous successful run, unchanged files are treated as before (skipped, with nothing to copy).
- Earlier runs are left untouched, so they stay readable as history.
- The current state is the repository's latest `succeeded` run.

**Deleted files.** Deleting a file cascades to its own symbols, references, analyses, chunks, and edges in every run. References in other files that had resolved to it keep their row with `resolved_file_id` set to NULL. In the new run, those references resolve as `unresolved`.

## Dependency resolution

`services/module-resolver.ts` is a pure, deterministic resolver that works against the repository's file paths. It never touches the file system and never runs code.

1. **Which references resolve.** Only references that have a specifier: imports, re-exports, `export *`, `require()`, and dynamic `import()`. Local export lists have no specifier, so their `resolution` is NULL.
2. **Classification.**

   | Specifier | Status |
   |---|---|
   | `./x`, `../x`, `.`, `..` | Resolved, or `unresolved` if no file matches |
   | Absolute (`/x`), empty, or escaping the repository root | `unresolved` |
   | Anything else (`react`, `@scope/pkg`, `node:fs`, `#internal`, `@/alias`) | `external`, never looked up |

3. **Candidates for a relative specifier**, tried in order. The first path that exists in the repository wins.
   1. The exact path (`./styles.css`, `./data.json`, `./file`), and, for a `.js`/`.jsx`/`.mjs`/`.cjs` specifier, the TypeScript sources of that output (`.ts`/`.tsx`/`.d.ts`, `.tsx`, `.mts`/`.d.mts`, `.cts`/`.d.cts`):
      - **TypeScript importers** try the TypeScript sources first, as `tsc` does: `import './util.js'` resolves to `util.ts` even when a compiled `util.js` is committed next to it. The exact `.js` path is the fallback.
      - **JavaScript importers** try the exact path first, then the TypeScript sources.
   2. The path plus an extension:
      - TypeScript importers (`.ts`, `.tsx`, `.mts`, `.cts`) try `.ts .tsx .d.ts .js .jsx .json`.
      - JavaScript importers try `.js .jsx .mjs .cjs .ts .tsx .d.ts .json`.
   3. The directory's `index` file, with the same extension list. A trailing `/`, `.` or `..` resolves to the directory only.

   Matching is case-sensitive, and the path is normalized first (`a/../b`, `//`).
4. **Edges.**
   - One `imports` edge per (source, target) pair, however many references contribute to it.
   - A file that imports itself gets `resolved` but no edge, because the schema forbids same-file edges without symbols.
   - Circular imports produce one edge in each direction.

**Not supported** (these resolve as `external` or `unresolved`, never as a guessed file):
- `tsconfig`/`jsconfig` path aliases and `baseUrl`. Unchanged files are not re-downloaded, so the configuration is not reliably available on every run.
- `package.json` `exports`, `imports`, `main`, and `browser` fields; workspace packages; `node_modules`.
- Query and hash suffixes (`./icon.svg?raw`).
- Case-insensitive file systems.
- Symbol-level edges (`calls`, `extends`, `implements`, and so on).

**Approximations.** Extension probing follows bundler conventions rather than Node's runtime. For example, `require('../colors')` resolves to a committed `colors.mjs` even when Node would load a build-generated `colors.js` that is not in the repository.

## Failure handling and transactions

| Failure | Effect |
|---|---|
| One file fails to analyze (analyzer returns `failed`/`timed_out`, or throws) | Recorded in `file_analyses` and in `stats.analysis`. The file and its chunks are still stored, and other files are unaffected. The run succeeds. |
| Any database error while persisting | The whole persist transaction rolls back: files, chunks, analysis rows, resolutions, and edges for that run. The run is then marked `failed` with `error_summary`, and the repository `failed`. |
| Previous results | Never modified by a later run. A failed run leaves the previous successful run as the latest valid snapshot. |
| Duplicate symbol keys | Dropped before insert and counted in `stats.analysis.duplicateSymbolsDropped`, so one unexpected duplicate cannot abort a run. |

**Event loop.** Analysis is synchronous per file, but bounded by the 2 s parse timeout and the 5,000-symbol limit. Network downloads between files yield to the event loop. Ingestion has no HTTP trigger or job runner yet. When one is added, run ingestion in the background (or move analysis to a worker thread) rather than inside a request.

**Truncated trees.** When GitHub returns a truncated tree, files missing from it are neither deleted nor copied forward, so that run's snapshot omits their chunks and analysis. They still count as resolution targets. The next complete run re-analyzes them (`filesMissingFromSnapshot`).

## Database setup

Apply migrations in order to the target database:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/002_allow_pending_content_hashes.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/003_persistent_code_intelligence.sql
```

Migration 003 aborts, changing nothing, if any `symbols` row has no `analysis_run_id`.

`db/migrations/rollback/003_persistent_code_intelligence.down.sql` reverts it. The rollback is **destructive** for data written after 003, so run it only with approval and a backup.

## Tests

| Suite | Runs where | Covers |
|---|---|---|
| `services/module-resolver.test.ts` | Always | Resolver rules, including TypeScript/JavaScript precedence |
| `services/repository-ingestion.test.ts` | Always | Ingestion wiring against a mocked pool: analyzer version, reuse and retry decisions, single-snapshot copy-forward |
| `database/migrations.integration.test.ts` | Needs PostgreSQL | Migration on existing data, guard, rollback, constraints |
| `services/code-intelligence.integration.test.ts` | Needs PostgreSQL | Full pipeline with a fixture repository and an in-memory GitHub, including retries, missing-snapshot files, newly resolvable imports, download failures, and analyzer versions |

The PostgreSQL suites run only when `TEST_DATABASE_URL` points at a dedicated test database. Each test file creates and drops its own schema.

```bash
createdb codeatlas_test
psql -d codeatlas_test -c 'CREATE EXTENSION IF NOT EXISTS pgcrypto'
TEST_DATABASE_URL=postgresql://localhost:5432/codeatlas_test npm test
```

Without the variable, those suites are reported as skipped locally.

**CI.** `.github/workflows/ci.yml` starts a `postgres:16` service and sets `TEST_DATABASE_URL`, so `npm test` runs every suite. It also sets `REQUIRE_DATABASE_TESTS=true`, which makes the database test files fail at load time instead of skipping if the URL is ever missing. The workflow runs on pushes and pull requests for `main` and `draft`.
