# Repository Assistant (Milestone 4)

The **Assistant** tab (`/repositories/:id/assistant`) answers questions about a repository from its latest analysis. It cites the exact files and lines it used and pins every answer to one analysis run.

**AI is disabled by default, and this build includes no AI provider.** The pipeline is complete and tested end to end with a deterministic fake provider: retrieval, sufficiency checks, streaming, citation validation, persistence, staleness and the UI. Answering real questions requires adding a provider adapter. No repository source is sent anywhere until one is added and configured.

## Local-first boundaries

- **Binding.** The API listens on `127.0.0.1`. Another interface needs `API_HOST`, `CODEATLAS_ALLOW_NETWORK=true` and `CODEATLAS_ALLOWED_HOSTS`; requests with any other `Host` name are refused (see `docs/INGESTION.md#network-binding`).
- **Identity.** It is the development identity seam, which is not authentication. There is no OAuth, no hosted multi-user deployment, and no private repository support.
- **AI off unless configured.** `CODEATLAS_AI_PROVIDER` must name an adapter compiled into the build. None exist, so any value fails startup. With AI disabled:
  - `GET /api/v1/ai/status` reports `{ enabled: false }`;
  - asking returns `503 ai_disabled`;
  - saved conversations stay readable.
- **Read-only.** The model gets no tools. Retrieval happens before the model is called, and nothing the model writes can run code, read files, call the network or change anything.
- **Logging.** Prompts and repository source are never logged. Provider errors are reduced to fixed messages, because provider error text can echo the prompt.

## How an answer is produced

1. **Pin the snapshot.** The latest successful run is resolved in one `REPEATABLE READ READ ONLY` transaction, as in the explorer. A running or failed newer run is ignored.
2. **Retrieve evidence** deterministically (`services/retrieval/`). There is no model in this step.
3. **Check sufficiency.** If there is no direct code match, or matches are too weak, the answer is "insufficient evidence" with the reason, and **the provider is never called**. These are heuristics: passing them does not mean an answer will be correct.
4. **Generate.** The provider receives the question, the bounded evidence, and up to 6 earlier turns (citations stripped). Each evidence item has a fresh random marker such as `[E:k3f9q2]`. `services/ai/prompt.ts` keeps trusted instructions in the system prompt and puts repository text in delimited data blocks whose closing tags are escaped.
5. **Validate citations on the server.**
   - While streaming, markers for evidence sent in *this* request become `[[cite:n]]`.
   - Any other marker is dropped: invented ids, ids from another request, typos.
   - `[[cite:…]]` text the provider writes itself is neutralized.
   - After the answer, every cited item is re-checked against the pinned run (line range and text hash) before it is stored.
   - Paths, line numbers and text always come from the server's evidence, never from model output.
6. **Persist exactly once.** The answer and its validated citations are written in one transaction. Failed, timed-out and cancelled answers keep any partial text, are never marked complete, and have no citations.

## Retrieval

Hybrid lexical and structural retrieval over one run. There are no embeddings, no pgvector and no external search infrastructure.

| Module | Role |
|---|---|
| `query.ts` | Question → terms: stop words removed, identifiers first, and a small pinned concept map (auth → login, session, token, …) |
| `identifiers.ts` | Splits camelCase, PascalCase, snake_case, kebab-case, dotted names, acronyms and digits (`XMLHttpRequest` → xml, http, request), keeping the joined original |
| `symbols.ts` | Symbol matches: **exact** identifier named in the question (10), **full** every name part matched (7), **word** (5), **partial** (1–5; concept-map terms count half; generic words like `get` don't match alone) |
| `lexical.ts` | PostgreSQL full-text search over analyzed code chunks, using each chunk's stored vector (`simple` configuration over the text plus its identifier-split form; migration 006), and path segment matches |
| `documentation.ts` | Markdown, reST and text files with the `english` configuration, ranked and budgeted separately |
| `dependencies.ts` | One hop over Phase 3 edges from the top 2 files (runtime edges first), with the imported names |
| `ranking.ts` | Deterministic file score: symbol + full-text (relative) + path + matched-term bonus; ×0.6 for tests and fixtures; ties by path in byte order |
| `spans.ts` | Symbol-aware spans (below) |
| `budget.ts` | At most 12 excerpts, 3 per file, 16,000 characters, 2 documentation excerpts and 4,000 documentation characters |
| `source.ts` | Text comes from the explorer's verified reconstruction (SHA-256 and size); unavailable or failing files are excluded and reported |

Generated, vendored and minified files are excluded from evidence, as are configuration, JSON and other non-code files.

### Spans (stored chunks unchanged)

Stored chunks stay as fixed 100-line blocks. Spans are derived per query:

- A matched symbol gives its whole definition, or its first 100 lines (marked truncated).
- A text match gives the innermost symbol around the best-matching line, or a ±15-line window inside a symbol that is too large.
- A file without symbols gives the stored chunk itself, the deterministic fallback.
- Overlapping spans merge when the result fits. Otherwise the lower-scored span is trimmed, so no line repeats; a method inside a matched class merges into the class.
- Every span keeps exact 1-based lines, its text's SHA-256, and the file's SHA-256.

`GET /api/v1/repositories/:id/evidence?q=…` returns the evidence for a question without AI, for inspection.

### What has been measured

On the controlled fixture (`apps/api/src/test-support/qa-fixture.ts`, asserted in `retrieval.integration.test.ts`):

| Question | Top evidence |
|---|---|
| How does authentication work? | `src/auth/session.ts` 10–27 (`SessionManager`), then `password.ts`, then `middleware.ts`. The test file ranks lower; the README is the only documentation, listed last; `dist/` and the minified file are excluded. |
| Where is user registration handled? | `src/users/register.ts` 1–11 (`registerUser`), plus `hashPassword` through one dependency hop |
| What happens when a task is submitted? | `src/tasks/submit.ts`, with `queue.ts` |
| Which files call getUserProfile? | `src/users/repository.ts` 18–21 (exact symbol) |
| How is the weather today? | Insufficient evidence (provider not called) |

**Not measured:**
- quality on real repositories beyond this fixture;
- recall for questions whose wording shares nothing with the code (a vocabulary gap is where embeddings might help later);
- performance on large repositories.

Code search reads a **stored** vector per chunk (`code_chunks.search_vector`, migration 006) instead of building one per chunk on every question. The vector is `code_chunk_search_vector(content)`: the `simple` configuration over the first 200,000 characters plus their identifier-split form. That is the same expression the search used to build per query, so matches and ranks are unchanged; `retrieval.integration.test.ts` checks both against the old per-query SQL. Searches read one run's chunks through `code_chunks_analysis_run_idx`. There is no GIN index (measured: little gain at current sizes). Documentation search still builds `english` vectors per query.

Measured on real code (`@octokit` and `zod` sources from `node_modules`, a 2,841-chunk run, local PostgreSQL 18), median per question:

| Question | Before 006 | After 006 |
|---|---|---|
| Where are types and interfaces declared? (1,814 matching chunks) | 1,723 ms | 25 ms |
| Where is the function that returns the value? (1,774) | 1,571 ms | 23 ms |
| How does authentication work? (586) | 794 ms | 25 ms |
| Where is paginateRest used? (380) | 613 ms | 18 ms |

The "after" times are from the implemented code (`docs/proposals/chunk-search-bench/bench-implemented.mts`). They range from 13 to 25 ms depending on the plan PostgreSQL picks: an index scan of the run when it is a small share of `code_chunks`, otherwise a sequential scan. Every question measured took 3–25 ms.

Costs: about 3.7 KB of storage per chunk (roughly 3.3 times the `code_chunks` table), and about 0.4 ms per new chunk at ingestion. Reused chunks copy their vector forward rather than recomputing it. Measured on the same repository: an unchanged re-ingest takes 470 ms (336 ms before 006), and an initial ingest of 2,841 chunks takes 2.9 s (1.7 s before). The full measurements, alternatives and rollback are in `docs/proposals/CHUNK_SEARCH_VECTOR.md`.

## Citations and snapshots

Each citation stores: repository, analysis run, file id (set to NULL if the file is later removed), path, kind, start and end line, the **exact cited text**, its SHA-256, and the file's SHA-256 in that run.

- Citations are verified against their own stored text and hash (`verified`). They never depend on the run's chunks still existing.
- An answer whose run is not the latest successful one is **stale**. A failed newer run does not make answers stale.
- Each citation reports `currentStatus` against the latest snapshot: `current`, `unchanged`, `changed`, or `missing`.
- Old citations are never rewritten. The UI shows the original cited text, labelled as from the original snapshot, and links to the current file at that line.

## Retention

`npm run prune-runs -w @codeatlas/api` runs a dry run by default; add `-- --apply` to delete. It is manual and bounded (10 runs by default, at most 100), and prints the target database first.

- **Prunable:** a succeeded run that is not its repository's latest success and is not referenced by any message or citation.
- **Kept:** the latest successful run, every referenced run, and every queued, running, failed or cancelled run.
- Each deletion locks the run, re-checks the conditions in its own transaction, then cascades to that run's chunks, symbols, references, analyses and edges.
- Foreign keys from messages and citations (NO ACTION) make deleting a referenced run fail outright.
- Cleanup was verified only in isolated test schemas. It has not been run against any development or QA database.

## API

| Route | Notes |
|---|---|
| `GET /api/v1/ai/status` | `{ enabled, provider, reason }`, no secrets |
| `GET /repositories/:id/conversations` | The user's conversations for an owned repository |
| `POST /repositories/:id/conversations` | `{ title? }` → 201 |
| `GET /repositories/:id/conversations/:cid` | Messages with status, run, commit, `stale`, citations with `verified` and `currentStatus` |
| `POST /repositories/:id/conversations/:cid/messages` | `{ content }` (≤ 2,000 characters). `503 ai_disabled`, `404 not_analyzed`, `409 answer_in_progress` (one answer streams per conversation), `503 retrieval_timeout` are plain JSON errors; otherwise `text/event-stream` |

**Event stream events:**

- `start`: `{ conversationId, userMessageId, assistantMessageId, snapshot, evidenceCount }`
- `delta`: `{ text }`, with `[[cite:n]]` placeholders
- `citations`: `{ citations }`, validated, sent once after the answer
- `done`: `{ assistantMessageId, status, content, rejectedCitations }`
- `error`: `{ code, message }`, a fixed safe message

When the client disconnects, the provider request is aborted and the answer is saved as `cancelled`. Answers left `streaming` by a stopped process are marked `failed` (`interrupted`) at the next startup. Every other existing ownership rule applies: another user's repository or conversation, or a malformed id, returns 404.

## Data model (migration 005)

`db/migrations/005_assistant_conversations.sql` is additive. Rollback: `rollback/005_assistant_conversations.down.sql`.

- **`messages` gains** `analysis_run_id`, `status`, `error_code` and `completed_at`. The new constraints are `NOT VALID`, so they apply to new rows without rejecting existing ones. A partial unique index allows one streaming answer per conversation.
- **New table `message_citations`.**
- **Reused from migration 001:** `conversations`, and the `messages` columns `content`, `model` and `token_usage`.

Apply it after 001–004: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/005_assistant_conversations.sql`.

**Migration 006** (`006_code_chunk_search_vector.sql`) adds the stored code-search vectors described under Retrieval. Code search needs it. Apply it with the API stopped: it locks `code_chunks` while it fills the vectors (about 0.4 ms per chunk), in one transaction. Rollback: `rollback/006_code_chunk_search_vector.down.sql`. Revert the code first, since search reads the column.

## Adding a real provider later

1. Implement `AnswerProvider` (`services/ai/provider.ts`).
   - Build prompts with `buildPrompt`.
   - Stream text events, and report usage if available.
   - Stop promptly when the signal aborts.
   - Throw `ProviderError` codes.
2. Register its name in `AVAILABLE_AI_PROVIDERS` (`config.ts`) and construct it in `server.ts`.
3. Review the provider's data-handling terms. Configuring it sends the retrieved source excerpts to that provider.

The fake provider (`test-support/fake-provider.ts`) is for tests only and is never selected by configuration.

## Testing

| Suite | Covers |
|---|---|
| `services/retrieval/retrieval-units.test.ts` | Identifier splitting, query normalization, symbol scoring, spans (nested, large, no symbols, overlaps), ranking, budget |
| `services/retrieval/retrieval.integration.test.ts` | Fixture questions with expected files and lines, documentation separation, exclusions, determinism, budget, exact text and hashes, SQL/TypeScript splitting parity, pinned runs, verification failures, endpoint ownership |
| `services/ai/ai-units.test.ts` | Marker streaming (split chunks, spoofing), citation validation, prompt boundary and escaping, safe provider errors |
| `routes/assistant.integration.test.ts` | AI disabled, isolation, the event-stream protocol, persisted citations, fabricated, foreign and spoofed markers, insufficient evidence (provider not called), history, failure, timeout, disconnect, 409, staleness (changed, unchanged, missing, failed run), retention, restart recovery, migration 005 and rollback |
| `apps/web` `RepositoryAssistantPage.test.tsx`, `lib/sse.test.ts` | Disabled state, saved conversations, stale and citation statuses, text-only rendering, citation navigation, streaming, stop, errors, 409, insufficient and failed answers, Enter and Shift+Enter |

For local browser checks, `test-support/fake-ai-server.ts` runs the API with the fake provider and the seeded fixture. It refuses any database not named `codeatlas_m4_qa*`.

## Not included

Embeddings, pgvector or any vector database; content-addressed storage or changes to chunk storage; private repositories; OAuth; hosted multi-user deployment; model tool use; shell execution; write actions; and any real AI provider.
