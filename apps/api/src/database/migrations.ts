import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { ADOPTION_CHECKS, type AdoptionCheck } from './migration-checks.js';

/**
 * Forward-only migration runner for `db/migrations/NNN_name.sql`.
 *
 * - Discovery: every top-level `NNN_name.sql` file, in numeric order. The
 *   numbers must run 001, 002, … with no gaps or duplicates. `rollback/`
 *   files are never discovered or executed.
 * - Tracking: `schema_migrations` in the connection's current schema, one
 *   row per migration with its file checksum and whether it was `applied`
 *   by this runner or `adopted` (recorded for an existing database after
 *   its schema was verified, without running the file).
 * - Atomicity: each file keeps its own `BEGIN;` … `COMMIT;`. The runner
 *   replaces that pair with its own transaction, so the migration and its
 *   tracking row commit together or not at all. `ANALYZE` statements after
 *   `COMMIT;` run once the transaction has committed.
 * - Concurrency: a session-level advisory lock per database and schema. A
 *   second runner fails immediately instead of waiting.
 * - Never automatic: nothing here runs when the API starts.
 */

export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../../../db/migrations/', import.meta.url));

export const TRACKING_TABLE = 'schema_migrations';

/** Advisory-lock class id ("CAMG"); the second key is hashtext(current_schema()). */
export const MIGRATION_LOCK_CLASS = 0x43414d47;

/** Wait at most this long for a table lock inside a migration, so a busy database fails instead of hanging. */
export const MIGRATION_LOCK_TIMEOUT = '30s';

const FILE_PATTERN = /^(\d{3})_[a-z0-9_]+\.sql$/;

export interface MigrationFile {
    /** Three-digit number, e.g. `006`. */
    id: string;
    filename: string;
    /** SHA-256 of the file as stored. */
    checksum: string;
    /** Statements between the file's `BEGIN;` and `COMMIT;`. */
    body: string;
    /** `ANALYZE` statements that follow `COMMIT;`. */
    postCommit: string[];
}

export interface MigrationRecord {
    id: string;
    filename: string;
    checksum: string;
    method: 'applied' | 'adopted';
    appliedAt: Date;
    executionMs: number | null;
}

export class MigrationError extends Error {
    constructor(
        message: string,
        readonly migration: string | null = null,
        readonly code: string | null = null
    ) {
        super(message);
        this.name = 'MigrationError';
    }
}

export class MigrationLockError extends MigrationError {
    constructor() {
        super('Another migration run holds the lock on this database and schema. Wait for it to finish, then try again.');
        this.name = 'MigrationLockError';
    }
}

// --- Discovery ---------------------------------------------------------------

/**
 * Splits a migration file into the statements inside its single top-level
 * transaction and the `ANALYZE` statements after it. Anything else is
 * refused rather than guessed at, so the runner never executes a file whose
 * transaction boundaries it does not understand.
 */
export function parseMigrationFile(filename: string, text: string): Pick<MigrationFile, 'body' | 'postCommit'> {
    const lines = text.split('\n');
    const isBegin = (line: string) => /^\s*BEGIN\s*;\s*(--.*)?$/i.test(line);
    const isCommit = (line: string) => /^\s*COMMIT\s*;\s*(--.*)?$/i.test(line);
    // `END;` is deliberately not listed: it closes PL/pgSQL blocks.
    const isOther = (line: string) => /^\s*(ROLLBACK|START\s+TRANSACTION|SAVEPOINT|RELEASE\s+SAVEPOINT)\b[^;]*;\s*(--.*)?$/i.test(line);
    const isQuiet = (line: string) => /^\s*(--.*)?$/.test(line);

    const begins = lines.flatMap((line, index) => (isBegin(line) ? [index] : []));
    const commits = lines.flatMap((line, index) => (isCommit(line) ? [index] : []));
    const fail = (reason: string) => {
        throw new MigrationError(`${filename}: ${reason}`, filename);
    };

    if (begins.length !== 1 || commits.length !== 1) fail('must contain exactly one "BEGIN;" line and one "COMMIT;" line.');
    const [begin] = begins as [number];
    const [commit] = commits as [number];
    if (commit < begin) fail('"COMMIT;" comes before "BEGIN;".');
    if (!lines.slice(0, begin).every(isQuiet)) fail('only comments may come before "BEGIN;".');
    if (lines.some(isOther)) fail('transaction control other than one BEGIN/COMMIT pair is not supported.');

    const postCommit: string[] = [];
    for (const line of lines.slice(commit + 1)) {
        if (isQuiet(line)) continue;
        if (!/^\s*ANALYZE\s+[a-z_][a-z0-9_]*\s*;\s*$/i.test(line)) fail('only "ANALYZE <table>;" may follow "COMMIT;".');
        postCommit.push(line.trim());
    }

    const body = lines.slice(begin + 1, commit).join('\n');
    if (!body.trim()) fail('the transaction is empty.');
    return { body, postCommit };
}

export async function discoverMigrations(directory = DEFAULT_MIGRATIONS_DIR): Promise<MigrationFile[]> {
    const entries = await readdir(directory, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.sql')).map((entry) => entry.name);

    const stray = files.filter((name) => !FILE_PATTERN.test(name));
    if (stray.length > 0) {
        throw new MigrationError(`Unexpected .sql file(s) in the migrations directory: ${stray.join(', ')}. Migration files are named NNN_lowercase_name.sql.`);
    }

    const sorted = files.sort();
    const migrations: MigrationFile[] = [];
    for (const [index, filename] of sorted.entries()) {
        const id = filename.slice(0, 3);
        const expected = String(index + 1).padStart(3, '0');
        if (id !== expected) {
            throw new MigrationError(
                migrations.some((migration) => migration.id === id)
                    ? `Two migration files share number ${id}.`
                    : `Migration numbers must run 001, 002, … without gaps: expected ${expected}, found ${filename}.`,
                filename
            );
        }
        const text = await readFile(path.join(directory, filename), 'utf8');
        migrations.push({ id, filename, checksum: sha256(text), ...parseMigrationFile(filename, text) });
    }
    return migrations;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// --- Tracking ----------------------------------------------------------------

const CREATE_TRACKING_TABLE = `
CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE} (
    id TEXT PRIMARY KEY CHECK (id ~ '^[0-9]{3}$'),
    filename TEXT NOT NULL UNIQUE,
    checksum_sha256 TEXT NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
    method TEXT NOT NULL CHECK (method IN ('applied', 'adopted')),
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    execution_ms INTEGER CHECK (execution_ms >= 0),
    applied_by TEXT NOT NULL DEFAULT current_user
)`;

async function currentTarget(client: PoolClient): Promise<{ database: string; schema: string }> {
    const { rows } = await client.query('SELECT current_database() AS database, current_schema() AS schema');
    if (!rows[0].schema) throw new MigrationError('The connection has no current schema (check search_path).');
    return { database: rows[0].database, schema: rows[0].schema };
}

async function readRecords(client: PoolClient): Promise<MigrationRecord[] | null> {
    const { rows } = await client.query(`SELECT to_regclass(quote_ident(current_schema()) || '.${TRACKING_TABLE}') IS NOT NULL AS exists`);
    if (!rows[0].exists) return null;
    const result = await client.query(
        `SELECT id, filename, checksum_sha256, method, applied_at, execution_ms FROM ${TRACKING_TABLE} ORDER BY id`
    );
    return result.rows.map((row) => ({
        id: row.id,
        filename: row.filename,
        checksum: row.checksum_sha256,
        method: row.method,
        appliedAt: row.applied_at,
        executionMs: row.execution_ms,
    }));
}

/** True when CodeAtlas tables exist in the current schema: a database set up before this runner. */
async function hasCodeAtlasTables(client: PoolClient): Promise<boolean> {
    const { rows } = await client.query(
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relkind = 'r'
            AND c.relname IN ('users', 'repositories', 'repository_files', 'analysis_runs', 'code_chunks')`
    );
    return rows[0].n > 0;
}

export interface MigrationStatus {
    database: string;
    schema: string;
    trackingTableExists: boolean;
    files: MigrationFile[];
    applied: MigrationRecord[];
    pending: MigrationFile[];
    /** Problems that stop `up` (and `adopt`) until resolved. */
    problems: string[];
    /** CodeAtlas tables exist but nothing is recorded: adopt before applying. */
    needsAdoption: boolean;
}

async function computeStatus(client: PoolClient, files: MigrationFile[]): Promise<MigrationStatus> {
    const target = await currentTarget(client);
    const records = await readRecords(client);
    const applied = records ?? [];
    const problems: string[] = [];
    const byId = new Map(files.map((file) => [file.id, file]));

    for (const [index, record] of applied.entries()) {
        const file = byId.get(record.id);
        if (!file) {
            problems.push(`${record.filename} is recorded as applied but no longer exists in the migrations directory.`);
        } else if (file.filename !== record.filename) {
            problems.push(`Migration ${record.id} is recorded as ${record.filename} but the file is now ${file.filename}.`);
        } else if (file.checksum !== record.checksum) {
            problems.push(`${record.filename} has changed since it was ${record.method}. Applied migrations must not be edited; add a new migration instead.`);
        }
        if (record.id !== String(index + 1).padStart(3, '0')) {
            problems.push(`Recorded migrations are not a contiguous sequence from 001 (found ${record.id} at position ${index + 1}).`);
            break;
        }
    }

    const appliedIds = new Set(applied.map((record) => record.id));
    return {
        ...target,
        trackingTableExists: records !== null,
        files,
        applied,
        pending: files.filter((file) => !appliedIds.has(file.id)),
        problems,
        needsAdoption: applied.length === 0 && (await hasCodeAtlasTables(client)),
    };
}

export interface RunnerOptions {
    directory?: string;
    log?: Pick<Console, 'log' | 'warn'>;
}

/** Read-only: never creates the tracking table or takes the lock. */
export async function getMigrationStatus(pool: Pool, options: RunnerOptions = {}): Promise<MigrationStatus> {
    const files = await discoverMigrations(options.directory);
    const client = await pool.connect();
    try {
        return await computeStatus(client, files);
    } finally {
        client.release();
    }
}

// --- Locking -----------------------------------------------------------------

async function withMigrationLock<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let locked = false;
    try {
        const { rows } = await client.query('SELECT pg_try_advisory_lock($1, hashtext(current_schema())) AS locked', [MIGRATION_LOCK_CLASS]);
        locked = rows[0].locked;
        if (!locked) throw new MigrationLockError();
        return await work(client);
    } finally {
        if (locked) {
            await client.query('SELECT pg_advisory_unlock($1, hashtext(current_schema()))', [MIGRATION_LOCK_CLASS]).catch(() => undefined);
        }
        client.release();
    }
}

// --- Apply -------------------------------------------------------------------

const boundedMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 300);

export interface MigrateResult {
    database: string;
    schema: string;
    applied: string[];
}

function blockers(status: MigrationStatus): string[] {
    return [
        ...status.problems,
        ...(status.needsAdoption
            ? [
                  `${status.database} (schema ${status.schema}) already has CodeAtlas tables but no migration records. ` +
                      'Running migrations would re-create them. Adopt the existing schema first: migrate adopt --through <NNN> --confirm.',
              ]
            : []),
    ];
}

/**
 * Applies pending migrations in order and stops at the first failure. A
 * failed migration is rolled back with its tracking row, so fixing the file
 * and running again resumes from it. Rollback files are never run.
 */
export async function runMigrations(pool: Pool, options: RunnerOptions = {}): Promise<MigrateResult> {
    const files = await discoverMigrations(options.directory);
    const log = options.log ?? console;

    return withMigrationLock(pool, async (client) => {
        // Read state only after taking the lock: another run may just have finished.
        const status = await computeStatus(client, files);
        const blocked = blockers(status);
        if (blocked.length > 0) throw new MigrationError(`Not applying migrations:\n- ${blocked.join('\n- ')}`);

        await client.query(CREATE_TRACKING_TABLE);
        const applied: string[] = [];
        for (const migration of status.pending) {
            log.log(`Applying ${migration.filename} …`);
            const started = performance.now();
            try {
                await client.query('BEGIN');
                await client.query(`SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`);
                await client.query(migration.body);
                await client.query(
                    `INSERT INTO ${TRACKING_TABLE} (id, filename, checksum_sha256, method, execution_ms) VALUES ($1, $2, $3, 'applied', $4)`,
                    [migration.id, migration.filename, migration.checksum, Math.round(performance.now() - started)]
                );
                await client.query('COMMIT');
            } catch (error) {
                await client.query('ROLLBACK').catch(() => undefined);
                const code = (error as { code?: string }).code ?? null;
                throw new MigrationError(
                    `${migration.filename} failed${code ? ` [${code}]` : ''}: ${boundedMessage(error)}\n` +
                        `It was rolled back and not recorded. ${applied.length} migration(s) applied before it stay applied. ` +
                        'Fix the cause and run "migrate up" again to resume from this migration.',
                    migration.filename,
                    code
                );
            }
            for (const statement of migration.postCommit) {
                await client.query(statement).catch((error: unknown) => {
                    log.warn(`${migration.filename} is applied, but "${statement}" failed: ${boundedMessage(error)}. Run it manually.`);
                });
            }
            applied.push(migration.filename);
            log.log(`Applied ${migration.filename} (${Math.round(performance.now() - started)} ms).`);
        }
        return { database: status.database, schema: status.schema, applied };
    });
}

// --- Adopt -------------------------------------------------------------------

export interface AdoptionFailure {
    migration: string;
    checks: string[];
}

export interface AdoptResult {
    database: string;
    schema: string;
    /** Migrations recorded by this call (or that would be, without `confirm`). */
    adopted: string[];
    alreadyRecorded: string[];
    confirmed: boolean;
}

async function verify(client: PoolClient, checks: readonly AdoptionCheck[]): Promise<string[]> {
    const failed: string[] = [];
    for (const check of checks) {
        const { rows } = await client.query(`SELECT (${check.sql}) AS ok`);
        if (rows[0].ok !== true) failed.push(check.description);
    }
    return failed;
}

/**
 * Records migrations 001…`through` as already applied, for a database set
 * up before this runner, WITHOUT running them. Every migration's schema
 * effects are verified first; any missing effect refuses the whole
 * adoption and records nothing. Without `confirm` it only verifies and
 * reports. Already-recorded migrations are left alone, so it is idempotent.
 */
export async function adoptMigrations(
    pool: Pool,
    options: RunnerOptions & { through: string; confirm: boolean }
): Promise<AdoptResult> {
    const files = await discoverMigrations(options.directory);
    if (!/^\d{3}$/.test(options.through)) throw new MigrationError('--through must be a three-digit migration number, e.g. 006.');
    const target = files.filter((file) => file.id <= options.through);
    if (!files.some((file) => file.id === options.through)) throw new MigrationError(`No migration ${options.through} exists.`);
    const unverifiable = target.filter((file) => !ADOPTION_CHECKS[file.id]);
    if (unverifiable.length > 0) {
        throw new MigrationError(
            `Cannot adopt ${unverifiable.map((file) => file.filename).join(', ')}: no schema verification is defined for it. Apply it with "migrate up" instead.`
        );
    }

    return withMigrationLock(pool, async (client) => {
        const status = await computeStatus(client, files);
        if (status.problems.length > 0) throw new MigrationError(`Not adopting:\n- ${status.problems.join('\n- ')}`);

        const recorded = new Set(status.applied.map((record) => record.id));
        const toAdopt = target.filter((file) => !recorded.has(file.id));

        // Verify every migration through `through`, recorded or not: adoption
        // asserts the whole prefix is present.
        const failures: AdoptionFailure[] = [];
        for (const file of target) {
            const failed = await verify(client, ADOPTION_CHECKS[file.id]!);
            if (failed.length > 0) failures.push({ migration: file.filename, checks: failed });
        }
        if (failures.length > 0) {
            throw new MigrationError(
                `Refusing to adopt: the schema of ${status.database} (schema ${status.schema}) does not match migrations 001–${options.through}. Nothing was recorded.\n` +
                    failures.map((failure) => `- ${failure.migration}:\n    - ${failure.checks.join('\n    - ')}`).join('\n')
            );
        }

        const result = {
            database: status.database,
            schema: status.schema,
            adopted: toAdopt.map((file) => file.filename),
            alreadyRecorded: target.filter((file) => recorded.has(file.id)).map((file) => file.filename),
            confirmed: options.confirm,
        };
        if (!options.confirm || toAdopt.length === 0) return result;

        await client.query('BEGIN');
        try {
            await client.query(CREATE_TRACKING_TABLE);
            for (const file of toAdopt) {
                await client.query(
                    `INSERT INTO ${TRACKING_TABLE} (id, filename, checksum_sha256, method) VALUES ($1, $2, $3, 'adopted')`,
                    [file.id, file.filename, file.checksum]
                );
            }
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        }
        return result;
    });
}
