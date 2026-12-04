# Proposal: stored search vectors for assistant code search

**Status: approved and implemented** as `db/migrations/006_code_chunk_search_vector.sql` (body identical to the proposal SQL below), with the application changes listed in section 3. This document is kept as the decision record.

Prepared against `9ca3b23`. Every measurement ran in disposable `ca_test_*` schemas in `codeatlas_test`, all dropped afterwards. The harness in `chunk-search-bench/` compares against the **pre-006** search: `bench-read.mts`, `bench-ingest.mts`, `verify-proposal.mts` and `verify-bloat.mts` must be run from a checkout of `9ca3b23`. `bench-implemented.mts` measures the implemented version.

Files:

| File | What it is |
|---|---|
| `docs/proposals/006_code_chunk_search_vector.sql` | The forward migration as approved (now `db/migrations/006_code_chunk_search_vector.sql`) |
| `docs/proposals/006_code_chunk_search_vector.down.sql` | The rollback as approved (now `db/migrations/rollback/006_code_chunk_search_vector.down.sql`) |
| `docs/proposals/chunk-search-bench/` | The benchmark and verification harness used for every number below |

## Implemented results

Measured with the implemented code (`bench-implemented.mts`, median of 3 ingests and 25 searches, same corpus and questions):

| | Before 006 (from section 8) | Implemented |
|---|---|---|
| Initial ingest, octokit-zod | 1,739 ms | 2,857 ms |
| Initial ingest, router-undici-vitest | 587 ms | 2,010 ms |
| Re-ingest, 5% changed | 385 ms | 540 ms |
| Re-ingest, unchanged | 336 ms | 470 ms (estimate was about 490 ms) |
| Code search, slowest question on octokit-zod | 1,723 ms | 25 ms |
| Code search, all 26 question and repository pairs | 24–1,723 ms | 3–25 ms |

- All 11,476 stored vectors equal `code_chunk_search_vector(content)`.
- Search is 13–16 ms in the section 7 state and 18–25 ms here. Here `octokit-zod` has three runs (a quarter of the table), so the planner chooses a sequential scan with hash joins instead of the run index (`EXPLAIN` confirmed; `VACUUM` did not change it).

## 1. Current implementation

`GET /api/v1/repositories/:id/evidence` and every assistant question call `retrieveEvidence` (`apps/api/src/services/retrieval/retrieve.ts:116`). It runs four lexical queries inside one `REPEATABLE READ` snapshot with a 5-second statement timeout: symbols, code text, paths, and documentation.

Code text search is `loadCodeTextHits` (`apps/api/src/services/retrieval/lexical.ts`):

```sql
SELECT c.repository_file_id, rf.path, c.chunk_index, c.start_line, c.end_line,
       ts_rank_cd(v.vec, q.q) AS rank
FROM code_chunks c
JOIN repository_files rf ON rf.id = c.repository_file_id
JOIN file_analyses fa ON fa.repository_file_id = c.repository_file_id
                     AND fa.analysis_run_id = c.analysis_run_id AND fa.status = 'analyzed'
CROSS JOIN (SELECT to_tsquery('simple', $2) AS q) q
CROSS JOIN LATERAL (
    SELECT to_tsvector('simple', left(c.content, 200000) || ' ' || <identifier split of the same text>) AS vec
) v
WHERE c.analysis_run_id = $1
  AND NOT <generated path>
  AND lower(left(c.content, 200000)) LIKE ANY ($4::text[])   -- Phase 2 pre-filter
  AND v.vec @@ q.q
ORDER BY rank DESC, rf.path COLLATE "C", c.chunk_index
LIMIT $3
```

How the pieces are built:
- **Query terms:** `normalizeQuestion` (`query.ts`) keeps identifiers and words, then **expands concepts**. For example, "authentication" adds auth, authenticate, login, session, token, jwt, password and credential. `tsqueryTerms` reduces each term to `[a-z0-9]{2,}`, and `orQuery` joins them with `|`.
- **The vector:** built per row, per question, from the chunk text plus its identifier-split form (`sqlIdentifierSplit` in `identifiers.ts`: four `regexp_replace` passes). Nothing is stored or indexed.
- **The Phase 2 pre-filter:** skips chunks that contain none of the terms as a case-insensitive substring. This is exact because terms are `[a-z0-9]+` and the `simple` configuration does not stem.

Schema (`db/migrations/001_initial_schema.sql:111`): `code_chunks` has `content`, an unused `embedding JSONB`, `UNIQUE (repository_file_id, analysis_run_id, chunk_index)` and an index on `repository_file_id`. **No index leads with `analysis_run_id`.**

How chunks are written (`apps/api/src/services/repository-ingestion.ts`), all inside the one persist transaction, so a failed run rolls back and the previous snapshot stays current:
- **New and changed files:** `insertChunks` performs batched `INSERT … SELECT FROM unnest(…)`.
- **Reused files:** one `INSERT … SELECT … FROM code_chunks WHERE repository_file_id = ANY($1) AND analysis_run_id = $3` copies the previous run's chunks forward.
- Chunks are never updated. They are deleted only by cascade, either when a file is removed or when a run is pruned.

Documentation search (`documentation.ts`) builds `english` vectors per row in the same way. It is out of scope here (see section 10).

## 2. Root cause

The cost is **building vectors**, not finding rows. In every `EXPLAIN (ANALYZE, BUFFERS)` plan for the current query, the run's chunks are found through the `(repository_file_id, analysis_run_id, chunk_index)` index in under a millisecond. Then each candidate row pays for `to_tsvector` over about 100 lines plus four regular-expression passes:

| Question (octokit-zod run, 2,841 chunks) | Rows reaching the vector | Time in the chunk scan | Total |
|---|---|---|---|
| Where is the function that returns the value? | 1,829 | 862 ms | 1,583 ms |
| Where is safeParse defined? | 985 | 766 ms | 1,179 ms |
| How are errors thrown? | 1,497 | 665 ms | 1,206 ms |

The Phase 2 pre-filter only removes chunks that contain **none** of the terms. Concept expansion means most real questions include a common word: "safeParse" adds `parse` and `defined`, and "createGitHubClient" adds `create`, `client` and `call`. So the filter removes a third or less of the rows, and nearly every remaining row's vector is still built. The cost grows linearly with run size. At the measured rate (about 0.85 ms of total query time per chunk that reaches the vector step), and with about 64% of chunks surviving the filter as in the slowest question, a run of about 9,000 chunks would pass the 5-second timeout on a common-word question. *This is an estimate extrapolated from the measurement, not measured.*

An index on the run alone does not help. With a `btree (analysis_run_id)` and the current query, times were unchanged (V1 in the results), because it doesn't remove the per-row vector work.

## 3. Recommended design

Store the vector once, when the chunk is written, and search the stored value.

1. **`code_chunk_search_vector(content text) RETURNS tsvector`**, an `IMMUTABLE PARALLEL SAFE` SQL function holding exactly today's expression (`simple` configuration, first 200,000 characters, plus the identifier-split text). It is the single definition, used by the backfill, the trigger and any writer.
2. **`code_chunks.search_vector tsvector NOT NULL`**: added as nullable, backfilled in the migration, then made `NOT NULL`. A writer that bypassed the trigger and left it empty would fail loudly rather than silently drop out of search.
3. **A `BEFORE INSERT OR UPDATE OF content` trigger** fills the vector when it is `NULL` and recomputes it if content ever changes.
   - Today's code, which doesn't know the column, keeps working the moment the migration is applied.
   - Updated code copies vectors forward for reused chunks instead of recomputing them. This is the main reason not to use a generated column; see section 4.
4. **`code_chunks_analysis_run_idx ON code_chunks (analysis_run_id)`**. With stored vectors, the planner reads the run's rows through this index and tests `search_vector @@ query` on each, in about 3.5 ms for 2,841 rows.
5. **No GIN index for now.** Measured, it helps only the rarest queries: 3.4 against 9.4 ms on 2,841 chunks, and 0.8 against 5.1 ms on the router run. It costs about 1.2 KB per chunk and adds work to every insert and copy. It can be added later in its own migration with `CREATE INDEX CONCURRENTLY` and no code change.

**Application changes this would need** (not made):
- `lexical.ts`: use `ts_rank_cd(c.search_vector, q.q)` and `c.search_vector @@ q.q`, and remove the `LATERAL` vector and the substring pre-filter (see "Pre-filter" below).
- `repository-ingestion.ts`: add `search_vector` to the column list and `SELECT` of the reused-chunk copy. `insertChunks` needs no change; the trigger fills new chunks.
- `test-support/database.ts`: add `006` to `MIGRATIONS`.
- **Tests:**
  - migration 006 applied on existing data;
  - `NOT NULL` enforced, the trigger filling vectors and recomputing them on update;
  - rollback;
  - an integration test asserting `code_chunk_search_vector(content)` equals the TypeScript expression for the fixture, so the two definitions can't drift while documentation search still uses the TypeScript one;
  - the existing retrieval fixture tests unchanged.
- **Docs:** `ASSISTANT.md`, `DATA_MODEL.md`, and the setup steps in `INGESTION.md`.

**Behaviour:** matching and ranking are unchanged. Verified on real code:
- 0 of 9,011 backfilled vectors differ from the expression the current query builds;
- **39 of 39** question and repository pairs return identical rows, order and `ts_rank_cd` values. Tokenization, stemming (none) and the 200,000-character cut-off are the same.

**Pre-filter:** remove it from code search. With stored vectors, the `LIKE` would read and lower-case each row's full text. Phase 2 measured that at about 54 ms per 4,000 chunks, several times the whole proposed query. *The combination was not benchmarked separately.* The documentation search never had it and is unaffected.

## 4. Alternatives considered

| Option | Result | Why not chosen |
|---|---|---|
| **Generated stored column** (`GENERATED ALWAYS AS (…) STORED`) | Same read speed and identical results (24/24 parity, measured) | The vector is recomputed on **every** copy-forward: copying 2,841 reused chunks rose from 33 ms to about 1,480 ms, and an **unchanged** re-ingest went from 336 ms to 1,716 ms. Adding it rewrites the table under an exclusive lock, and changing the expression later means dropping and re-adding the column. (PostgreSQL 18 also defaults `GENERATED` to *virtual*, which cannot be stored or indexed, so `STORED` must be explicit.) |
| **Manual column, no trigger** | Same as recommended | Current code would hit the `NOT NULL` constraint as soon as the migration ran, so migration and code would have to land at exactly the same moment, and any future writer that forgets the column breaks ingestion. The trigger costs nothing on the copy path (the vector is supplied) and removes both risks. |
| **Expression GIN index, no column** | Not run | Ranking still needs the vector for every matching row, so common-word queries (the target) would still build about 1,800 vectors per question. It also relies on the query repeating the indexed expression exactly. |
| **Index on the run only** (V1) | No improvement (1,571 → 1,580 ms) | The cost is vector building, not row lookup. |
| **Stored vector + GIN + run index** (V2) | Fastest for rare terms | +11 MB (about 1.2 KB per chunk) and slower writes: initial ingest about 150–330 ms slower than without GIN, vector-copying 2,841 chunks 172 → 456 ms. Deferred, not rejected. |
| **Stored vector without positions** (`strip()`), to cut storage | Not run | `ts_rank_cd` needs positions, so ranking would change. |
| **One vector per distinct content** (separate table keyed by `content_sha256`), deduplicated across runs | Not run | Would remove the per-run duplication of vectors, but it is content-addressed storage, which Milestone 4 explicitly kept out of scope. A larger design. |
| **Composite GIN** `(analysis_run_id, search_vector)` | Not run | Needs the `btree_gin` extension. No new extensions without approval. |
| **Embeddings / vector search** | — | Out of scope for this tool. |

## 5. Proposed migration

`docs/proposals/006_code_chunk_search_vector.sql`, reproduced:

```sql
BEGIN;

CREATE FUNCTION code_chunk_search_vector(content text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN to_tsvector('simple'::regconfig,
        left(content, 200000) || ' ' ||
        regexp_replace(regexp_replace(regexp_replace(regexp_replace(left(content, 200000),
            '([a-z0-9])([A-Z])', '\1 \2', 'g'),
            '([A-Z]+)([A-Z][a-z])', '\1 \2', 'g'),
            '([A-Za-z])([0-9])', '\1 \2', 'g'),
            '[_$./-]+', ' ', 'g'));

ALTER TABLE code_chunks ADD COLUMN search_vector tsvector;

UPDATE code_chunks SET search_vector = code_chunk_search_vector(content);

ALTER TABLE code_chunks ALTER COLUMN search_vector SET NOT NULL;

CREATE FUNCTION code_chunks_fill_search_vector() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.search_vector IS NULL THEN
            NEW.search_vector := code_chunk_search_vector(NEW.content);
        END IF;
    ELSIF NEW.content IS DISTINCT FROM OLD.content THEN
        NEW.search_vector := code_chunk_search_vector(NEW.content);
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER code_chunks_fill_search_vector
    BEFORE INSERT OR UPDATE OF content ON code_chunks
    FOR EACH ROW EXECUTE FUNCTION code_chunks_fill_search_vector();

CREATE INDEX code_chunks_analysis_run_idx ON code_chunks (analysis_run_id);

COMMIT;

ANALYZE code_chunks;
```

Execution notes:
- **Not `CONCURRENTLY`.** `ADD COLUMN` takes an `ACCESS EXCLUSIVE` lock that is held until `COMMIT`, which covers the whole backfill. A concurrent index build can't run inside a transaction, and would gain nothing while that lock is held. Keeping everything in one transaction makes the migration atomic.
- **Run it with the API stopped**, as migrations are today (`psql -v ON_ERROR_STOP=1 -f …`). Reads of `code_chunks` (explorer, assistant) would otherwise block for the duration.
- **Backfill:** a single `UPDATE`. A batched, resumable backfill is only worth it for databases far larger than this tool targets (see section 8).
- **Requires PostgreSQL 14 or later** for the `RETURN` function body. CI uses 16; the measurements ran on 18.6.
- **Deploy order:** apply the migration, then deploy the code. Old code keeps working through the trigger in between.

## 6. Benchmark plan (as run)

**Dataset: real code, served through the existing in-memory GitHub seam, ingested by the real pipeline.**

| Repository | Source | Files | Size | Chunks | Analyzed chunks |
|---|---|---|---|---|---|
| `octokit-zod` | `node_modules/@octokit`, `node_modules/zod` | 1,130 | 8.2 MB | 2,841 | 2,677 |
| `router-undici-vitest` | `react-router`, `undici`, `vitest`, `@vitest` | 488 | 9.3 MB | 2,953 | 577 (most is bundled `dist/`) |
| `codeatlas` | this repository's `apps/*/src` and `docs` | 180 | 1.1 MB | 376 | 359 |

`octokit-zod` is also re-ingested with 5% of its files changed, so the table holds two runs of it, as it would before pruning. In total: 9,011 chunks and 14.9 MB.

**Questions (13).** Each goes through the real `normalizeQuestion`. The categories reflect the measured match counts in section 7; concept expansion makes most "identifier" questions match widely.
- Typical: "How does authentication work?", "How are failed HTTP requests retried?", "How is pagination implemented?"
- Common words: "Where is the function that returns the value?", "What does this module export?"
- Identifiers: "Where is safeParse defined?", "What calls createGitHubClient?", "Where is paginateRest used?"
- Few matches: "How does the throttling plugin handle secondary rate limits?"
- Many matches: "Where are types and interfaces declared?", "How are errors thrown?"
- No or near-zero matches: "Where is quuxfrobnicate implemented?", "Is zzqvx used?"

**Method.**
- The **current** numbers call the shipped `loadCodeTextHits` itself. The **proposed** query is the same SQL shape reading `search_vector`.
- Same schema, same runs, same questions.
- **Latency:** 3 warm-up calls, then 25 timed calls per question and repository, on one pooled connection. Wall time includes planning and the round trip. Reported as median and p95.
- **Plans:** `EXPLAIN (ANALYZE, BUFFERS)` for three representative questions, before and after.
- **Ingestion:** 3 repetitions, rotating the order of the baseline, generated and generated-without-GIN schemas. Initial ingests of two repositories, then a 5%-changed and an unchanged re-ingest. Median and p95.
- **Copy-forward micro-benchmark:** 5–10 repetitions, each inside `BEGIN … ROLLBACK`.
- **Parity:** row-for-row JSON equality, including rank, before and after the migration and after the rollback.
- **Storage:** `pg_relation_size`, TOAST, `pg_indexes_size`, `pg_column_size`.

**Commands** (from `apps/api`, against the disposable test database only):

```bash
TEST_DATABASE_URL=postgresql://localhost/codeatlas_test node --import tsx ../../docs/proposals/chunk-search-bench/bench-read.mts
TEST_DATABASE_URL=postgresql://localhost/codeatlas_test node --import tsx ../../docs/proposals/chunk-search-bench/bench-ingest.mts
TEST_DATABASE_URL=postgresql://localhost/codeatlas_test node --import tsx ../../docs/proposals/chunk-search-bench/verify-proposal.mts
TEST_DATABASE_URL=postgresql://localhost/codeatlas_test node --import tsx ../../docs/proposals/chunk-search-bench/verify-bloat.mts
```

`REPS` sets the number of repetitions, and results go to `BENCH_OUT`, which defaults to a temp directory. Each script creates its own `ca_test_*` schema through `createTestSchema` and drops it at the end.

**Environment and limits:**
- MacBook (Apple silicon), PostgreSQL 18.6 (Postgres.app), `shared_buffers` 128 MB, `work_mem` 4 MB. CI uses PostgreSQL 16; the SQL is compatible, but timings were not taken there.
- **Warm cache only.** Clearing the OS page cache needs a server restart or root, which this shared local server doesn't allow. The whole dataset (at most 60 MB) fits in memory, so cold-cache numbers would mostly add disk read time to both designs.
- One machine, one dataset. The read-path gains are large enough (5–110×, largest on the slowest questions) that noise doesn't affect the conclusion; the ingestion overheads are moderate and carry more uncertainty.

## 7. Results (measured)

### Code search latency, median / p95 in ms

The "with GIN" column (V2) is the earlier variant that also had a GIN index; it is shown for comparison only.

| Repository | Question | Matching chunks | Current (Phase 2) | Proposed | With GIN (V2) |
|---|---|---|---|---|---|
| octokit-zod | How does authentication work? | 586 of 2,841 | 793.6 / 828.0 | 12.7 / 41.1 | 8.8 |
| octokit-zod | How are failed HTTP requests retried? | 529 | 726.8 / 735.2 | 11.7 / 27.2 | 7.1 |
| octokit-zod | How is pagination implemented? | 25 | 107.1 / 109.0 | 7.6 / 7.9 | 4.4 |
| octokit-zod | Where is the function that returns the value? | 1,774 | **1,571 / 1,576** | **13.6 / 14.0** | 13.6 |
| octokit-zod | What does this module export? | 1,374 | 903.4 / 923.6 | 10.2 / 11.7 | 10.0 |
| octokit-zod | Where is safeParse defined? | 949 | 1,169.7 / 1,205.4 | 12.5 / 12.7 | 12.6 |
| octokit-zod | What calls createGitHubClient? | 785 | 1,039.8 / 1,042.2 | 12.4 / 12.5 | 12.2 |
| octokit-zod | Where is paginateRest used? | 380 | 612.5 / 615.8 | 9.4 / 9.6 | 3.4 |
| octokit-zod | How does the throttling plugin handle secondary rate limits? | 89 | 349.7 / 350.8 | 8.8 / 8.9 | 5.0 |
| octokit-zod | Where are types and interfaces declared? | 1,814 | **1,723 / 1,741** | **15.7 / 16.8** | 15.8 |
| octokit-zod | How are errors thrown? | 1,453 | 1,201 / 1,206 | 14.5 / 20.3 | 13.4 |
| octokit-zod | Where is quuxfrobnicate implemented? | 12 | 84.3 / 84.9 | 7.4 / 7.7 | 4.3 |
| router-undici-vitest | How does authentication work? | 104 of 2,953 | 125.1 / 162.6 | 6.0 / 6.3 | 5.3 |
| router-undici-vitest | How are failed HTTP requests retried? | 356 | 320.2 / 322.7 | 7.1 / 7.3 | 9.3 |
| router-undici-vitest | Where is the function that returns the value? | 475 | 375.5 / 378.0 | 6.7 / 6.8 | 6.4 |
| router-undici-vitest | How are errors thrown? | 377 | 342.5 / 414.4 | 6.5 / 6.8 | 6.6 |
| router-undici-vitest | Where is paginateRest used? | 7 | 29.7 / 30.8 | 5.1 / 5.2 | 0.8 |
| router-undici-vitest | Where is quuxfrobnicate implemented? | 9 | 24.4 / 25.1 | 5.0 / 5.0 | 4.3 |

All 13 questions on all three repositories were measured; the full lists are produced by the harness. Proposed `codeatlas` times are 4.6–6.0 ms, except "What does this module export?" at 12.2 ms (p95 58.3 ms). Queries with no matches take 3.3–5 ms. For context, documentation search (unchanged) takes 26–39 ms on `octokit-zod` and 78–128 ms on `router-undici-vitest` per question.

**Plans after the change:** `Bitmap Index Scan on code_chunks_analysis_run_idx` (2,841 rows), then `search_vector @@ query` on each row, in 3.4–3.6 ms; total execution 12–13 ms for the common-word questions, against 1,179–1,583 ms before.

**Parity:** identical rows, order and ranks for 39 of 39 question and repository pairs. 0 of 9,011 backfilled vectors differ from the current expression.

## 8. Storage and ingestion impact

**Storage (measured, 9,011 chunks):**

| State | Heap | TOAST | Indexes | Total |
|---|---|---|---|---|
| Before | 10.8 MB | 2.9 MB | 1.2 MB | **14.9 MB** |
| Right after migration (old row versions still present) | 22.1 MB | 34.7 MB | 1.9 MB | 58.8 MB |
| After `VACUUM FULL` (507 ms, exclusive lock) | 11.4 MB | 36.2 MB | 1.1 MB | **48.7 MB** |

- **Vectors average 3,220 bytes** stored, against 1,198 bytes for the compressed chunk text. tsvectors compress poorly. Net cost: about **+3.7 KB per chunk**, roughly 3.3× the `code_chunks` table. The run index is 144 KB.
- A plain `VACUUM` makes the dead row versions reusable but doesn't shrink the files; `VACUUM FULL` does, under an exclusive lock.
- **A failed migration attempt also leaves dead space:** its rolled-back backfill raised the table to 102 MB until vacuum.
- Vectors are duplicated per run, like `content`, so retention (`prune-runs`) bounds the total.
- *Estimates (linear, not measured):* 100,000 chunks (about 10 million lines across all retained runs) → about +370 MB; 1,000,000 chunks → about +3.7 GB.

**Ingestion (measured, median of 3):**

| Step | Current | Generated column | Generated, no GIN |
|---|---|---|---|
| Initial octokit-zod (2,841 chunks) | 1,739 ms | 3,005 ms | 2,852 ms |
| Initial router-undici-vitest (2,953 chunks) | 587 ms | 2,363 ms | 2,035 ms |
| Re-ingest, 5% changed | 385 ms | 1,709 ms | 1,540 ms |
| Re-ingest, unchanged | 336 ms | 1,716 ms | 1,483 ms |

- New chunks cost about 0.4 ms each to vectorize, in any design.
- The generated column also recomputes every **reused** chunk. The recommended design copies it instead (measured with the trigger in place, 10 repetitions):
  - copying 2,841 reused chunks with the vector copied takes **181 ms** (p95 216 ms);
  - with the trigger computing the vector (today's code, before its update) it takes **1,189 ms**;
  - copying without any vector (current) takes 33 ms.
- *Estimate:* with the updated code, an unchanged re-ingest of octokit-zod would take about 336 + 150 ≈ 490 ms (not run, because the application code was not changed).
- With today's code after the migration (the trigger path), an unchanged re-ingest measured 1,517 ms, which is correct but slow. This is why the code change should follow the migration closely.

**Migration time (measured):**
- Backfill: 3.9 s for 9,011 chunks, about 0.43 ms per chunk. Every other statement took 6 ms or less, and `ANALYZE` 69 ms.
- *Estimates (linear):* 100,000 chunks about 45 s; 1,000,000 chunks about 7–8 minutes, with `code_chunks` locked throughout.

**Locks and availability:**
- `ACCESS EXCLUSIVE` on `code_chunks` for the whole migration, so explorer and assistant reads block. Stop the API first.
- The rollback takes the same lock briefly; dropping a column is a catalog change with no rewrite.

**Connection pool (10 connections):**
- The migration runs offline, so no effect.
- At runtime, a code search holds its connection for about 10 ms instead of up to 1.7 s, which relieves the pool.
- The ingestion persist transaction grows by about 0.4 ms per new chunk. The runner processes one job at a time and holds a single connection, so the pool is unaffected.
- **Memory:** a common-word question reads about 1,800 stored vectors (about 6 MB detoasted) instead of building them. The `ORDER BY … LIMIT 40` stays a top-N sort within `work_mem`.

**Updates and deletes:**
- Chunks are never updated today. The trigger only recomputes if content changes.
- Deletes (file removal, run pruning) cascade as before and simply remove more data per row.
- The new run index also gives pruning's cascade an index for finding a run's chunks. *That side effect was not measured.*

## 9. Rollback plan

`docs/proposals/006_code_chunk_search_vector.down.sql`:

```sql
BEGIN;
DROP TRIGGER IF EXISTS code_chunks_fill_search_vector ON code_chunks;
DROP FUNCTION IF EXISTS code_chunks_fill_search_vector();
DROP INDEX IF EXISTS code_chunks_analysis_run_idx;
ALTER TABLE code_chunks DROP COLUMN IF EXISTS search_vector;
DROP FUNCTION IF EXISTS code_chunk_search_vector(text);
COMMIT;
```

- **Order:** revert the application code first (search would otherwise reference a missing column), then run the rollback with the API stopped.
- **Data loss:** none. Only derived data is removed; every vector can be recomputed from `content`. Chunks, runs and snapshots are untouched.
- **Locks:** a brief `ACCESS EXCLUSIVE`, with no table rewrite. The disk space of dropped vectors is reclaimed only by `VACUUM FULL`.
- **A forward migration that fails partway** rolls back completely. Verified: an error injected before `COMMIT` left no column, function, trigger or index, and the retry succeeded. Run `VACUUM` afterwards to reclaim the aborted backfill's dead rows.
- **Retry safety:**
  - The forward migration is atomic and can be rerun after a failure. After a *success* it would fail on `CREATE FUNCTION`, by design; it is tracked like the other numbered migrations.
  - The rollback uses `IF EXISTS` throughout and was run twice without error.
- **Verifying Phase 2 behaviour after rollback:**
  - in the harness: after rollback, the current `loadCodeTextHits` returned exactly its pre-migration results (39 of 39), and ingestion worked;
  - on a real database: run the retrieval integration tests and the `/evidence` fixture questions, then confirm `\d code_chunks` shows no `search_vector`.

## 10. Risks and open questions

1. **Storage, about 3.3× `code_chunks`.** Acceptable for a local tool with retention? If not, the next options are stripping positions (which changes ranking) or deduplicating by content (larger design).
2. **Two definitions of the vector while documentation search still uses the TypeScript one.** Mitigated by the proposed equality test. The vector's behaviour would then be fixed by migration: changing it means a new migration that redefines the function and recomputes every row.
3. **PostgreSQL upgrades.** Stored vectors reflect the server's text-search parser when they were written. A parser change in a major upgrade would warrant a recompute (`UPDATE code_chunks SET search_vector = code_chunk_search_vector(content)`). This is rare; note it in the upgrade docs.
4. **The trigger adds hidden logic on `code_chunks`.** It is small and covered by tests, and it is what makes the migration safe to apply before the code change.
5. **Documentation search** stays at 26–128 ms per question and becomes the largest lexical cost. Should a stored `english` vector follow, at similar storage cost? Not proposed here.
6. **GIN:** deferred. Worth revisiting if single runs grow well beyond about 20,000 chunks or rare-term latency matters.
7. **Measured only on PostgreSQL 18 and on one machine.** The SQL needs PostgreSQL 14 or later; CI (16) would exercise it once implemented.
8. **Migration downtime** grows linearly, at about 45 s per 100,000 chunks (estimate). This is fine for the expected sizes, but the API must be stopped.

## 11. Recommendation

**Approve, with the stored column + trigger + run index design, and without GIN.**

- The target problem is real and grows with repository size. On real code, common-word and many-match questions take 0.9–1.7 s on a 2,841-chunk run today, and would reach the 5-second timeout at roughly 9,000 chunks.
- The proposal brings every measured question to **3–16 ms median**, with byte-identical results and ranks. That is 60–110× faster for the slow questions (for example 1,723 → 15.7 ms) and 5–11× for questions that were already cheap (for example 29.7 → 5.1 ms).
- The costs are concrete and bounded: about **+3.7 KB of storage per chunk**, about **0.4 ms per new chunk** at ingest, about 150 ms more per 2,841 reused chunks, and a locked migration of about 0.43 ms per chunk.
- It is rollback-safe with no data loss.
- The generated-column alternative was rejected on measured evidence: it makes every re-ingest pay for every chunk again.

If approved, implementation would be one change: migration 006, the two application edits, and the tests and docs listed in section 3. It would then be verified against the full test suite and this harness before any commit.
