# Database migrations

Schema changes are SQL files in `db/migrations/` (`001_initial_schema.sql` … `006_code_chunk_search_vector.sql`), applied by a small runner that records what each database has. **Nothing runs automatically**: the API never migrates on startup.

All commands use `DATABASE_URL` from the repository-root `.env` (or the environment) and print the target database and schema first. The connection string is never printed.

| Command | What it does | Changes the database? |
|---|---|---|
| `npm run migrate -w @codeatlas/api -- status` | Lists recorded (`applied` or `adopted`) and pending migrations, and any problems | No |
| `npm run migrate -w @codeatlas/api -- plan` (or `up --dry-run`) | Shows exactly what `up` would apply, in order, or why it would refuse | No |
| `npm run migrate -w @codeatlas/api -- up` | Applies pending migrations in order | Yes |
| `npm run migrate -w @codeatlas/api -- adopt --through 006` | Verifies an existing schema against migrations 001–006 | No |
| `npm run migrate -w @codeatlas/api -- adopt --through 006 --confirm` | Verifies, then records 001–006 as already applied **without running them** | Yes (tracking rows only) |

Exit codes: `0` success, `1` refused or failed, `2` usage error.

## How it works

- **Discovery.** Every top-level `NNN_lowercase_name.sql` file, in numeric order. Numbers must run 001, 002, … with no gaps or duplicates, and any other `.sql` file in the folder is an error. Files in `db/migrations/rollback/` are never discovered or run.
- **Tracking.** A `schema_migrations` table in the target schema, created by the first `up` or `adopt --confirm`:

  | Column | Meaning |
  |---|---|
  | `id` | Migration number, e.g. `006` (primary key) |
  | `filename` | File name, unique |
  | `checksum_sha256` | SHA-256 of the file when it was recorded |
  | `method` | `applied` (run by the runner) or `adopted` (verified and recorded, not run) |
  | `applied_at` | When it was recorded |
  | `execution_ms` | Run time for `applied`; null for `adopted` |
  | `applied_by` | The PostgreSQL role that recorded it |

- **One transaction per migration.** Each file keeps its own `BEGIN;` … `COMMIT;` so it can still be run with `psql`. The runner replaces that pair with its own transaction and inserts the tracking row inside it, so a migration and its record commit together or not at all. `ANALYZE <table>;` lines after `COMMIT;` (as in 006) run after the commit. A file with any other transaction structure is refused, not guessed at.
- **Lock timeout.** Inside a migration, waiting for a table lock gives up after 30 s, so a busy database fails clearly instead of hanging. Stop the API before migrating anyway.
- **Concurrency.** A PostgreSQL advisory lock per database and schema. A second `up` or `adopt` started while one is running fails immediately with "Another migration run holds the lock".
- **Edited files.** If an applied file's checksum no longer matches, or a recorded file is missing or renamed, `status` reports it and `up` and `adopt` refuse to run. Applied migrations must never be edited; add a new one.
- **Existing databases.** If CodeAtlas tables exist but nothing is recorded (a database migrated by hand with `psql` before the runner existed), `up` refuses, because re-running 001 would try to re-create everything. Adopt it instead (below).

## Checking status and previewing

```bash
npm run migrate -w @codeatlas/api -- status
npm run migrate -w @codeatlas/api -- plan
```

Neither command writes anything, creates the tracking table, or takes the lock.

## Applying migrations

1. Stop the API. Some migrations lock tables (006 locks `code_chunks` while it fills the search vectors, about 0.4 ms per chunk).
2. Preview: `npm run migrate -w @codeatlas/api -- plan`.
3. Apply: `npm run migrate -w @codeatlas/api -- up`.
4. Start the API.

On a new, empty database, `up` applies 001–006. Running `up` again applies nothing.

## Adopting an existing database

For a database whose migrations were applied by hand. Adoption **records** migrations; it never runs them.

`adopt --through NNN` checks every migration from 001 to NNN against the live schema before recording anything. The checks are per migration (`apps/api/src/database/migration-checks.ts`): enum types and their labels, tables, columns with their types and nullability, constraints (including one that 003 drops), indexes, functions and their volatility, and enabled triggers. A database with only some of the tables, or with a migration partly applied or later altered, fails. If any check fails, the whole adoption is refused, the failing checks are listed per migration, and nothing is recorded. Without `--confirm` it only verifies and reports. Running it again after success records nothing new.

### Adopting `codeatlas_dev`

**`codeatlas_dev` is not a 001–006 database.** A read-only check (4 December 2026) found migrations **001, 002 and 006** applied, but **not 003–005**: no `module_references`, `file_analyses`, `ingestion_jobs` or `message_citations` tables, and none of the columns 003 and 005 add. It held 1 user, 1 repository and 0 code chunks. So `adopt --through 006` refuses it (correctly), and the app's ingestion and assistant routes cannot work on it until 003–005 exist.

`up` cannot simply apply 003–006 after adopting 001–002, because 006's objects already exist and re-running 006 would fail. The path below removes 006's objects first. They are **derived data only** (a function, a computed column, a trigger and an index; no source data is lost), and `up` re-creates them.

This exact sequence was rehearsed on a `pg_dump` copy of `codeatlas_dev`: 001–002 were adopted, 003–006 applied in order, a second `up` applied nothing, and the user and repository rows were kept. It has **not** been run on `codeatlas_dev` itself.

1. Stop the API. Optionally back up first: `pg_dump codeatlas_dev > codeatlas_dev_backup.sql`.
2. Make sure `DATABASE_URL` points at `codeatlas_dev`. Each command prints `Database: codeatlas_dev (schema public)` first; stop if it shows anything else.
3. Check the state. Expect `0 recorded, 6 pending` and the "already has CodeAtlas tables but no migration records" notice:

   ```bash
   npm run migrate -w @codeatlas/api -- status
   ```

4. Verify 001–002 without writing. Expect `Schema verified for migrations 001–002`. (`adopt --through 006` lists the missing 003–005 objects, if you want to see them.)

   ```bash
   npm run migrate -w @codeatlas/api -- adopt --through 002
   ```

5. Remove 006's derived objects so that `up` can apply 006 in order after 003–005:

   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/rollback/006_code_chunk_search_vector.down.sql
   ```

6. Record 001–002 as adopted, preview, then apply 003–006:

   ```bash
   npm run migrate -w @codeatlas/api -- adopt --through 002 --confirm
   npm run migrate -w @codeatlas/api -- plan
   npm run migrate -w @codeatlas/api -- up
   ```

   `plan` should list 003, 004, 005 and 006. Migration 003 aborts, changing nothing, if any `symbols` row has no `analysis_run_id`.

7. Confirm. Expect `adopted` for 001–002, `applied` for 003–006, `0 pending`, and a second `up` printing `Nothing to apply.`:

   ```bash
   npm run migrate -w @codeatlas/api -- status
   ```

8. Start the API.

Steps 5–6 change `codeatlas_dev`'s schema, so run them only when you have decided to. Steps 3–4 are read-only.

A database that is behind (for example 001–005 applied by hand) is adopted through its last migration (`adopt --through 005 --confirm`), and then `up` applies the rest.

## When a migration fails

`up` stops at the first failing migration. The output names the file, the PostgreSQL error code and a short message:

```text
Applying 007_example.sql …
007_example.sql failed [42P07]: relation "example" already exists
It was rolled back and not recorded. 6 migration(s) applied before it stay applied. Fix the cause and run "migrate up" again to resume from this migration.
```

- The failing migration is rolled back completely, together with its tracking row. Migrations before it stay applied and recorded, and later ones are not attempted.
- A file that failed was never recorded, so it may still be corrected. Fix the cause (the file, the data, or a lock held by a running API), check with `plan`, and run `up` again. It resumes at the failed migration.
- `[55P03] lock timeout` means another session held a lock on a table the migration needed for 30 s. Stop the API and retry.
- If the process is killed mid-migration, PostgreSQL rolls the transaction back and the advisory lock is released with the connection. Run `status`, then `up`.
- If an `ANALYZE` after a migration fails, the migration stays applied and a warning names the statement to run by hand.

## Manual rollback

Rollbacks are **never** run by the runner. Scripts exist for 003–006 in `db/migrations/rollback/NNN_name.down.sql`; there are none for 001 (the whole schema) or 002. Roll back only the latest applied migration, one at a time, newest first:

1. Stop the API, and revert the application code that depends on the migration first (for example, code search reads the column 006 adds).
2. Run the rollback script:

   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/rollback/006_code_chunk_search_vector.down.sql
   ```

3. Remove its tracking row, so `status` shows it pending again:

   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "DELETE FROM schema_migrations WHERE id = '006'"
   ```

4. Check with `npm run migrate -w @codeatlas/api -- status`.

Read each rollback script's header first: it says what is dropped and whether any data is lost.

## Adding a migration

1. Create `db/migrations/NNN_short_name.sql` with the next number. Wrap the statements in one `BEGIN;` … `COMMIT;` pair; only `ANALYZE <table>;` may follow `COMMIT;`. Statements that cannot run in a transaction (such as `CREATE INDEX CONCURRENTLY`) are not supported by the runner.
2. Add the file name to `MIGRATIONS` in `apps/api/src/test-support/database.ts`, which the PostgreSQL test suites use (a test checks the two lists match).
3. Add a rollback script in `db/migrations/rollback/` if the change can be undone.
4. Add adoption checks in `migration-checks.ts` only if a database might need to adopt the migration instead of running it.
5. Never edit a migration after it has been applied anywhere.

## Tests

`apps/api/src/database/migration-runner.test.ts` covers, on throwaway schemas:
- **Fresh database:** applies everything in order, and every adoption check passes afterwards.
- **Repeated runs:** apply nothing twice.
- **Dry run:** changes nothing.
- **Concurrency:** the lock refuses a second run, and two simultaneous runs never apply anything twice.
- **Failure:** stops at the failing migration and rolls it back, and a later run resumes once the file is fixed.
- **Edited files:** an edited applied file blocks `up`.
- **Adoption:**
  - adopts a hand-migrated 001–006 schema without running anything and leaves application data unchanged;
  - adopts a database that is behind, then `up` applies the rest;
  - refuses an altered schema (dropped trigger, changed nullability) or a schema with only a few tables;
  - each migration's checks fail on a schema stopped just before it.
- **Discovery:** files with transaction structure the runner doesn't support, gaps, duplicates and stray files are refused.
