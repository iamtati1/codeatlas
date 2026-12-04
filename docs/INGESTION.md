# Repository ingestion workflow

Users can queue ingestion of a public GitHub repository through the API or the web app, and follow it until it succeeds or fails. Ingestion itself is unchanged: `ingestRepository` downloads, analyzes, and persists a snapshot as described in [CODE_INTELLIGENCE.md](CODE_INTELLIGENCE.md). This milestone adds a job around it.

## Development identity (not authentication)

Repository and ingestion routes need a user, because every repository belongs to one (`repositories.owner_user_id`). CodeAtlas has no authentication yet. Until it does, a **development identity seam** lets one local developer act as one fixed user.

It is enabled **only** when all three hold:

```bash
NODE_ENV=development
AUTH_MODE=development
CODEATLAS_DEV_USER_EMAIL=you@example.com   # must be a valid email
```

- With any other configuration, the seam is disabled and every route under `/api/v1/repositories` and `/api/v1/ingestions` returns `401 unauthenticated`. That includes `NODE_ENV` unset, `test`, or `production`.
- When enabled, the API upserts that user by email and logs a warning at startup. If `AUTH_MODE` is set but the other conditions fail, it logs why the seam is disabled.
- **This is not authentication.** Anyone who can reach the API acts as that user. Never set these variables in production.
- Real authentication replaces `createIdentityMiddleware` in `apps/api/src/http/identity.ts`. Routes only read `getRequestUser(response)`.

## API

All routes are under `/api/v1` and require the identity above. Errors have the shape `{ "error": { "code", "message", "details?" } }`.

A repository or job that belongs to another user returns `404`, exactly as if it did not exist. Malformed ids also return `404`.

| Method & route | Result |
|---|---|
| `POST /repositories/ingestions` with body `{ "owner", "repo" }` | `202 { job }`. Returns `400 invalid_request` for invalid GitHub names, `400 invalid_json`, and `409 ingestion_in_progress` with `details.jobId` when the same user already has a queued or running job for that repository (compared case-insensitively). |
| `POST /repositories/:repositoryId/ingestions` | Re-ingests an existing repository. `202`, `404`, or `409`. |
| `GET /repositories` | The user's repositories, each with `latestRun`, `latestSucceededRun`, and `activeJob`. |
| `GET /repositories/:repositoryId` | One repository, with the same fields. |
| `GET /ingestions?limit=1..50` | The user's most recent jobs (default 20). |
| `GET /ingestions/:jobId` | One job. |

A job looks like this:

```json
{
  "id": "…", "status": "queued | running | succeeded | failed",
  "phase": "starting | fetching_repository | run_created | processing_files | persisting | resolving_dependencies",
  "progress": { "processed": 12, "total": 40, "downloaded": 9 },
  "owner": "octocat", "repo": "hello-world",
  "repositoryId": "… or null", "analysisRunId": "… or null",
  "errorSummary": null, "createdAt": "…", "startedAt": "…", "completedAt": "…", "updatedAt": "…"
}
```

**Progress is never a percentage.** The `processed` and `total` fields count files examined. `downloaded` counts files fetched from GitHub; unchanged files are reused rather than downloaded. Saving and resolving have no meaningful fraction, so they are reported as phases only.

`repositoryId` and `analysisRunId` are set as soon as ingestion creates them. A failed job keeps them, so its `analysis_runs` row is findable.

## Jobs and the runner

- **Storage.** Jobs live in `ingestion_jobs` (migration `004_ingestion_jobs.sql`). A partial unique index allows one queued or running job per owner and repository. This rejects duplicate requests; it is **not** a lock against concurrent ingestion.
- **Running.** `services/ingestion-runner.ts` runs inside the API process.
  - It claims the oldest queued job with `FOR UPDATE SKIP LOCKED`.
  - It runs one job at a time, which protects GitHub's rate limit and keeps event-loop contention low.
  - It polls every 2 seconds, and a new request wakes it immediately. A wake or a stop that arrives while a claim is in flight is remembered, so a job queued at that moment is not left waiting for the next poll, and shutdown does not wait a full poll interval.
- **Progress writes.** `services/ingestion-progress.ts` turns the synchronous `onProgress` callback into ordered, non-blocking database writes:
  - At most one write is in flight and one is pending; newer state is merged into the pending write.
  - `run_created` and phase changes are always written.
  - File counts are written at most once per second, plus the final count.
  - A failed progress write is logged and counted in `progress.writeFailures`, and later writes continue.
- **Finishing a job.** Pending writes are flushed before the final status is written. The final write takes the repository and run ids from memory, so they are recorded even if an earlier progress write failed.
- **If the final status write fails,** it is retried after 0.25, 1 and 4 seconds, since a transient database error would otherwise leave the job `running` (and the web app polling it) until a restart. If every attempt fails, the job stays `running`, and restart recovery marks it failed; it is never reported as succeeded.
- **Database connections.** The pool (`database/pool.ts`) has an `error` listener: when PostgreSQL closes an idle connection (a restart, an administrator, a network drop), the broken connection is discarded and logged, and the next query opens a new one. Without the listener, Node treats that event as an uncaught exception and the API process exits.
- **Logs.** Runner, ingestion, pool and shutdown errors are logged as the error name, code and a short single-line message, like unhandled API errors.

## Restarts

The runner assumes **one API process per database.** At startup, before the runner or the server starts, `recoverInterruptedJobs` runs one transaction:

1. Every job still `running` is marked `failed` ("Interrupted: the API process stopped before this ingestion finished.").
2. Those jobs' unfinished analysis runs are marked `failed`. These are the linked run, plus any `running` run of the same repository created after the job started, which covers a crash before the run id was recorded.
3. Those repositories' `indexing_status` changes from `indexing` to `failed`.

What recovery leaves alone:
- **Queued jobs** are processed normally.
- **Successful runs and their snapshot data** are never modified, so the last good snapshot remains current.

Running two API processes against one database would make each process's startup recovery fail the other's active jobs. Multiple processes are not supported.

## Shutdown

On `SIGINT` or `SIGTERM`:

1. The HTTP server stops accepting requests, and the runner stops claiming jobs.
2. Both are given up to `SHUTDOWN_TIMEOUT_MS` (default 60,000 ms) to finish in-flight requests and the active job, including its final status write.
3. If both finish in time, the database pool is closed and the process exits `0`.
4. If not, the process exits `1` **without closing the pool.**
   - An ingestion cannot be cancelled, so the pool is never closed while one might still use it.
   - Ending the process stops the worker. PostgreSQL rolls back its open transaction.
   - The job and its run, still `running`, are recovered as failed at the next startup.

A second signal takes the forced path immediately.

## Web app

- **`/`** (Overview) counts your repositories: total, analyzed, ingesting, and those whose latest ingestion failed. The top bar re-checks the API every 30 seconds and when the window regains focus.
- **`/repositories`** lists your repositories and has a form that accepts `owner/name` or a GitHub URL. Queued and running jobs are shown with their phase and file counts, polled every 2 seconds. Active jobs reappear after a reload.
- **`/repositories/:id`** shows the latest successful and latest runs, and offers **Re-ingest**.
- The API URL comes from `VITE_API_URL` (default `http://localhost:4000`).

## Running it locally

1. Apply every migration in `db/migrations/` in order (001–006) to your development database; on an existing database, apply only the ones not yet applied. Ingestion needs 004; the repository assistant routes need 005; assistant code search (`/evidence` and answers) needs 006. Stop the API while applying 006 (it locks `code_chunks` while it fills the vectors).
2. Set the three development identity variables in `.env`.
3. Run `npm run dev`.

## GitHub access and rate limits

Ingestion reads public repositories through the GitHub REST API (`services/github.ts`). Each file is one request, plus a few for the repository, branch and tree.

- **Without a token**, GitHub allows 60 requests per hour.
- **With `GITHUB_TOKEN`** set on the server (a fine-grained token with read-only access to public repositories), the limit is 5,000 per hour. The token stays in the server process: it is never stored in the database, returned by the API, sent to the browser, or written to logs or error messages. There is no token UI, and private repositories are not supported.

Retries are bounded so a rate limit can never stall the single ingestion worker:

- Rate-limit responses (403/429) are detected from `retry-after` and `x-ratelimit-remaining`/`x-ratelimit-reset`. If GitHub asks for a wait of at most 30 seconds, the request is retried after that wait; a longer wait fails the job immediately with a message such as "GitHub rate limit reached; GitHub asks to wait 46 min. Set GITHUB_TOKEN for a higher limit".
- Server errors and network failures are retried with backoff (1 s, 2 s, 4 s, capped at 8 s).
- At most 3 retries per request; every request has a 30-second timeout.
- No database connection is held while waiting: GitHub calls happen outside ingestion's transactions.
- If a shutdown times out waiting for the active job, the runner cancels that job's GitHub requests and waits.

A failed ingestion is visible on the job, and the previous snapshot is kept.

## Network binding

The API is local-first. It listens on `127.0.0.1` by default (`API_HOST`). Listening on another interface requires both `API_HOST` and `CODEATLAS_ALLOW_NETWORK=true`; startup fails otherwise. The development identity is not authentication, so only expose the API on a network you trust. All settings are validated at startup (`src/config.ts`); invalid settings stop the server with a message that never includes secret values.

**Allowed host names.** Every request, health checks included, must carry a `Host` header naming `localhost`, `127.0.0.1` or `[::1]` (any port), or a name listed in `CODEATLAS_ALLOWED_HOSTS`; anything else gets `403 host_not_allowed`. This blocks DNS rebinding, where a web page on another site points its own host name at 127.0.0.1 to reach the local API. `CODEATLAS_ALLOW_NETWORK=true` requires `CODEATLAS_ALLOWED_HOSTS`: list the names or addresses clients use, comma-separated, without ports or wildcards.

**Response headers.** The API sends `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`, and no `X-Powered-By`. Unexpected errors are logged as the error name, code and a short single-line message only, never the full error object or stack.

**Web dev server.** `npm run dev` serves the web app on `localhost` only. To reach it from another device on a trusted network, run `npm run dev:lan -w @codeatlas/web` (binds `0.0.0.0`); the API then needs its own network settings above, and `WEB_ORIGIN` set to the web app's address.

**Dependencies.** Web build tools are pinned to exact versions, and CI runs `npm audit --audit-level=high` after installing.

## Tests

| Suite | Covers |
|---|---|
| `http/identity.test.ts` | All three identity conditions; 401 without an identity |
| `database/migrations.integration.test.ts` | Migration 004 on existing data, constraints, rollback |
| `services/ingestion-progress.test.ts` | Write ordering, merging, throttling, flush, failure handling |
| `services/ingestion-jobs.integration.test.ts` | Job store, runner, a wake or stop during an empty claim, final-status retries and give-up, restart recovery, graceful and timed-out shutdown, no use of a closed pool |
| `database/pool.integration.test.ts` | The pool survives PostgreSQL terminating an idle connection, logs a bounded summary, and reconnects |
| `http/errors.test.ts` | Request bodies over 1 MB (413) and unsupported encodings (415) are client errors, not logged 500s |
| `routes/repositories.integration.test.ts` | Every route, validation, ownership (404 for other users), and one end-to-end ingestion through the API |
| `services/repository-ingestion.test.ts` | `onProgress` event order and counts |
| `services/github.test.ts` | Token and no-token requests, rate-limit waits, fail-fast, exhausted retries, timeouts, cancellation, no token in errors |
| `services/github-ingestion.integration.test.ts` | No pool connection held during GitHub waits; a timed-out shutdown cancels the job's GitHub work |
| `config.test.ts` | Localhost default, explicit network opt-in with allowed host names, configuration validation, AI disabled by default |
| `http/host-guard.test.ts` | Allowed and rejected Host names on every route (health included), configured names, security headers, bounded error logging |
| `apps/web` (Vitest + jsdom) | Input parsing, API client errors, form, status polling, pages |

The PostgreSQL suites need `TEST_DATABASE_URL` (see [CODE_INTELLIGENCE.md](CODE_INTELLIGENCE.md#tests)). CI provides it. The root `npm test` runs the API and web suites.
