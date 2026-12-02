
import { afterEach, describe, expect, it } from 'vitest';
import {
    createTestSchema,
    TEST_DATABASE_URL,
    type TestSchema,
} from '../test-support/database.js';

const ROLLBACK_003 = 'rollback/003_persistent_code_intelligence.down.sql';

/** Seeds one row in every table that existed before migration 003. */
async function seedLegacyData(db: TestSchema['pool']) {
    const user = await db.query(
        "INSERT INTO users (email) VALUES ('legacy@example.test') RETURNING id"
    );
    const repository = await db.query(
        `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url)
         VALUES ($1, 42, 'legacy/repo', 'main', 'public', 'https://github.com/legacy/repo') RETURNING id`,
        [user.rows[0].id]
    );
    const repositoryId = repository.rows[0].id;
    const files = await db.query(
        `INSERT INTO repository_files (repository_id, path, content_sha256, blob_sha)
         VALUES ($1, 'src/a.ts', 'hash-a', 'blob-a'), ($1, 'src/b.ts', NULL, 'blob-b')
         RETURNING id, path`,
        [repositoryId]
    );
    const [fileA, fileB] = files.rows;
    const run = await db.query(
        `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status)
         VALUES ($1, 'commit-1', 'codeatlas-v1', 'succeeded') RETURNING id`,
        [repositoryId]
    );
    const runId = run.rows[0].id;

    await db.query(
        `INSERT INTO code_chunks (repository_file_id, analysis_run_id, chunk_index, start_line, end_line, content, content_sha256)
         VALUES ($1, $2, 0, 1, 1, 'export {}', 'chunk-hash')`,
        [fileA.id, runId]
    );
    await db.query(
        `INSERT INTO symbols (repository_file_id, qualified_name, kind, start_line, end_line, signature, analysis_run_id)
         VALUES ($1, 'legacyFn', 'function', 1, 3, 'function legacyFn()', $2)`,
        [fileA.id, runId]
    );
    await db.query(
        `INSERT INTO dependency_edges (analysis_run_id, source_file_id, target_file_id, kind)
         VALUES ($1, $2, $3, 'imports')`,
        [runId, fileA.id, fileB.id]
    );

    return { repositoryId, runId, fileA, fileB };
}

async function snapshotLegacyTables(db: TestSchema['pool']) {
    const tables = [
        'users',
        'repositories',
        'repository_files',
        'analysis_runs',
        'code_chunks',
        'dependency_edges',
    ];
    const snapshot: Record<string, unknown[]> = {};

    for (const table of tables) {
        snapshot[table] = (await db.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
    }

    snapshot.symbols = (
        await db.query(
            `SELECT id, repository_file_id, qualified_name, kind, start_line, end_line, signature, analysis_run_id, created_at
             FROM symbols ORDER BY id`
        )
    ).rows;

    return snapshot;
}

async function tableExists(db: TestSchema['pool'], table: string) {
    const result = await db.query('SELECT to_regclass($1) AS oid', [table]);
    return result.rows[0].oid !== null;
}

describe.skipIf(!TEST_DATABASE_URL)('migration 003 (PostgreSQL)', () => {
    let schema: TestSchema | undefined;

    afterEach(async () => {
        await schema?.dispose();
        schema = undefined;
    });

    async function preMigrationSchema() {
        schema = await createTestSchema({
            migrations: ['001_initial_schema.sql', '002_allow_pending_content_hashes.sql'],
        });
        return schema;
    }

    it('applies to an existing schema and preserves every existing row', async () => {
        const { pool, applyMigration } = await preMigrationSchema();
        await seedLegacyData(pool);
        const before = await snapshotLegacyTables(pool);

        await applyMigration('003_persistent_code_intelligence.sql');

        expect(await snapshotLegacyTables(pool)).toEqual(before);

        const symbol = await pool.query(
            'SELECT name, start_column, end_column, export_type, modifiers FROM symbols'
        );

        expect(symbol.rows).toEqual([
            { name: null, start_column: 0, end_column: 0, export_type: 'none', modifiers: [] },
        ]);
        expect(await tableExists(pool, 'module_references')).toBe(true);
        expect(await tableExists(pool, 'file_analyses')).toBe(true);
    });

    it('aborts without changing anything when a symbol has no analysis run', async () => {
        const { pool, applyMigration } = await preMigrationSchema();
        const { fileA } = await seedLegacyData(pool);

        await pool.query(
            `INSERT INTO symbols (repository_file_id, qualified_name, kind, start_line, end_line)
             VALUES ($1, 'orphan', 'function', 5, 5)`,
            [fileA.id]
        );
        const before = await snapshotLegacyTables(pool);

        await expect(applyMigration('003_persistent_code_intelligence.sql')).rejects.toThrow(
            /symbols rows without analysis_run_id/
        );

        expect(await snapshotLegacyTables(pool)).toEqual(before);
        expect(await tableExists(pool, 'module_references')).toBe(false);

        const nullable = await pool.query(
            `SELECT is_nullable FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'symbols' AND column_name = 'analysis_run_id'`
        );
        expect(nullable.rows[0].is_nullable).toBe('YES');
    });

    it('rolls back cleanly and can be re-applied', async () => {
        const { pool, applyMigration, applySqlFile } = await preMigrationSchema();
        await seedLegacyData(pool);
        const before = await snapshotLegacyTables(pool);

        await applyMigration('003_persistent_code_intelligence.sql');
        await applySqlFile(ROLLBACK_003);

        expect(await snapshotLegacyTables(pool)).toEqual(before);
        expect(await tableExists(pool, 'module_references')).toBe(false);
        expect(await tableExists(pool, 'file_analyses')).toBe(false);

        const constraints = await pool.query(
            `SELECT conname FROM pg_constraint
             WHERE conrelid = 'symbols'::regclass AND contype = 'u'`
        );
        expect(constraints.rows.map((row) => row.conname)).toEqual([
            'symbols_repository_file_id_qualified_name_start_line_analys_key',
        ]);

        await applyMigration('003_persistent_code_intelligence.sql');
        expect(await tableExists(pool, 'module_references')).toBe(true);
    });
});

describe.skipIf(!TEST_DATABASE_URL)('migration 003 constraints (PostgreSQL)', () => {
    let schema: TestSchema | undefined;

    afterEach(async () => {
        await schema?.dispose();
        schema = undefined;
    });

    async function migratedWithData() {
        schema = await createTestSchema();
        const seeded = await seedLegacyData(schema.pool);
        return { pool: schema.pool, ...seeded };
    }

    it('requires an analysis run for every symbol', async () => {
        const { pool, fileA } = await migratedWithData();

        await expect(
            pool.query(
                `INSERT INTO symbols (repository_file_id, qualified_name, kind, start_line, end_line)
                 VALUES ($1, 'noRun', 'function', 1, 1)`,
                [fileA.id]
            )
        ).rejects.toThrow(/null value in column "analysis_run_id"/);
    });

    it('allows same-name symbols on one line only at different columns', async () => {
        const { pool, fileA, runId } = await migratedWithData();
        const insert = (column: number) =>
            pool.query(
                `INSERT INTO symbols (repository_file_id, analysis_run_id, qualified_name, kind, start_line, end_line, start_column)
                 VALUES ($1, $2, 'a', 'variable', 9, 9, $3)`,
                [fileA.id, runId, column]
            );

        await insert(0);
        await insert(15);
        await expect(insert(15)).rejects.toThrow(/symbols_run_file_position_key/);
    });

    it('enforces module reference resolution invariants', async () => {
        const { pool, fileA, fileB, runId } = await migratedWithData();
        const insert = (ordinal: number, specifier: string | null, resolution: string | null, target: string | null) =>
            pool.query(
                `INSERT INTO module_references (analysis_run_id, repository_file_id, ordinal, kind, specifier,
                     start_line, end_line, start_column, end_column, resolution, resolved_file_id)
                 VALUES ($1, $2, $3, 'import', $4, 1, 1, 0, 10, $5, $6)`,
                [runId, fileA.id, ordinal, specifier, resolution, target]
            );

        await insert(0, './b', 'resolved', fileB.id);
        await insert(1, 'react', 'external', null);
        await insert(2, null, null, null);
        await expect(insert(0, './c', 'unresolved', null)).rejects.toThrow(/duplicate key/);
        await expect(insert(3, null, 'unresolved', null)).rejects.toThrow(/check constraint/);
        await expect(insert(4, 'react', 'external', fileB.id)).rejects.toThrow(/check constraint/);
    });

    it('keeps references but clears their target when the target file is deleted', async () => {
        const { pool, fileA, fileB, runId } = await migratedWithData();

        await pool.query(
            `INSERT INTO module_references (analysis_run_id, repository_file_id, ordinal, kind, specifier,
                 start_line, end_line, start_column, end_column, resolution, resolved_file_id)
             VALUES ($1, $2, 0, 'import', './b', 1, 1, 0, 10, 'resolved', $3)`,
            [runId, fileA.id, fileB.id]
        );
        await pool.query('DELETE FROM repository_files WHERE id = $1', [fileB.id]);

        const reference = await pool.query('SELECT resolution, resolved_file_id FROM module_references');
        expect(reference.rows).toEqual([{ resolution: 'resolved', resolved_file_id: null }]);
        expect((await pool.query('SELECT count(*)::int AS n FROM dependency_edges')).rows[0].n).toBe(0);
    });

    it('cascades analysis rows when the source file is deleted', async () => {
        const { pool, fileA, runId } = await migratedWithData();

        await pool.query(
            `INSERT INTO file_analyses (analysis_run_id, repository_file_id, status, language)
             VALUES ($1, $2, 'analyzed', 'typescript')`,
            [runId, fileA.id]
        );
        await pool.query('DELETE FROM repository_files WHERE id = $1', [fileA.id]);

        for (const table of ['file_analyses', 'symbols', 'module_references', 'dependency_edges']) {
            const count = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
            expect(count.rows[0].n, table).toBe(0);
        }
    });

    it('enforces file analysis status invariants', async () => {
        const { pool, fileA, runId } = await migratedWithData();
        const insert = (status: string, skipReason: string | null, error: string | null) =>
            pool.query(
                `INSERT INTO file_analyses (analysis_run_id, repository_file_id, status, skip_reason, error_message)
                 VALUES ($1, $2, $3, $4, $5)`,
                [runId, fileA.id, status, skipReason, error]
            );

        await expect(insert('skipped', null, null)).rejects.toThrow(/check constraint/);
        await expect(insert('failed', null, null)).rejects.toThrow(/check constraint/);
        await expect(insert('analyzed', 'minified', null)).rejects.toThrow(/check constraint/);
        await insert('failed', null, 'boom');
        await expect(insert('analyzed', null, null)).rejects.toThrow(/duplicate key/);
    });

    it('rejects a duplicate file-level dependency edge in one run', async () => {
        const { pool, fileA, fileB, runId } = await migratedWithData();

        // seedLegacyData already inserted fileA → fileB for this run.
        await expect(
            pool.query(
                `INSERT INTO dependency_edges (analysis_run_id, source_file_id, target_file_id, kind)
                 VALUES ($1, $2, $3, 'imports')`,
                [runId, fileA.id, fileB.id]
            )
        ).rejects.toThrow(/dependency_edges_run_file_pair_key/);

        // Other kinds and the reverse direction are distinct edges.
        await pool.query(
            `INSERT INTO dependency_edges (analysis_run_id, source_file_id, target_file_id, kind)
             VALUES ($1, $2, $3, 'references'), ($1, $3, $2, 'imports')`,
            [runId, fileA.id, fileB.id]
        );
    });
});

describe.skipIf(!TEST_DATABASE_URL)('migration 004 ingestion jobs (PostgreSQL)', () => {
    let schema: TestSchema | undefined;

    afterEach(async () => {
        await schema?.dispose();
        schema = undefined;
    });

    async function schemaThrough003() {
        schema = await createTestSchema({
            migrations: [
                '001_initial_schema.sql',
                '002_allow_pending_content_hashes.sql',
                '003_persistent_code_intelligence.sql',
            ],
        });
        return schema;
    }

    async function migratedWithUsers() {
        schema = await createTestSchema();
        const seeded = await seedLegacyData(schema.pool);
        const users = await schema.pool.query('SELECT id FROM users');
        const other = await schema.pool.query(
            "INSERT INTO users (email) VALUES ('other@example.test') RETURNING id"
        );
        return { pool: schema.pool, ownerId: users.rows[0].id as string, otherId: other.rows[0].id as string, ...seeded };
    }

    const insertJob = (
        pool: TestSchema['pool'],
        ownerId: string,
        repo: { owner: string; name: string },
        status = 'queued'
    ) =>
        pool.query(
            `INSERT INTO ingestion_jobs (owner_user_id, github_owner, github_repo, status, started_at, completed_at, error_summary)
             VALUES ($1, $2, $3, $4::ingestion_job_status,
                     CASE WHEN $4::text <> 'queued' THEN now() END,
                     CASE WHEN $4::text IN ('succeeded', 'failed') THEN now() END,
                     CASE WHEN $4::text = 'failed' THEN 'boom' END)
             RETURNING id`,
            [ownerId, repo.owner, repo.name, status]
        );

    it('applies on top of migrations 001–003 and preserves every existing row', async () => {
        const { pool, applyMigration } = await schemaThrough003();
        await seedLegacyData(pool);
        const before = await snapshotLegacyTables(pool);

        await applyMigration('004_ingestion_jobs.sql');

        expect(await snapshotLegacyTables(pool)).toEqual(before);
        expect(await tableExists(pool, 'ingestion_jobs')).toBe(true);
    });

    it('allows one active job per owner and repository, case-insensitively', async () => {
        const { pool, ownerId, otherId } = await migratedWithUsers();

        await insertJob(pool, ownerId, { owner: 'Octo', name: 'Repo' });
        await expect(insertJob(pool, ownerId, { owner: 'octo', name: 'REPO' })).rejects.toThrow(
            /ingestion_jobs_one_active_per_repository/
        );
        await expect(insertJob(pool, ownerId, { owner: 'octo', name: 'repo' }, 'running')).rejects.toThrow(
            /ingestion_jobs_one_active_per_repository/
        );

        // Other owners, other repositories, and finished jobs are unaffected.
        await insertJob(pool, otherId, { owner: 'octo', name: 'repo' });
        await insertJob(pool, ownerId, { owner: 'octo', name: 'other' });
        await insertJob(pool, ownerId, { owner: 'octo', name: 'repo' }, 'succeeded');
        await insertJob(pool, ownerId, { owner: 'octo', name: 'repo' }, 'failed');
    });

    it('enforces status invariants', async () => {
        const { pool, ownerId } = await migratedWithUsers();
        const raw = (status: string, startedAt: boolean, completedAt: boolean, error: string | null) =>
            pool.query(
                `INSERT INTO ingestion_jobs (owner_user_id, github_owner, github_repo, status, started_at, completed_at, error_summary)
                 VALUES ($1, 'o', $2, $3, CASE WHEN $4 THEN now() END, CASE WHEN $5 THEN now() END, $6)`,
                [ownerId, `r-${Math.random()}`, status, startedAt, completedAt, error]
            );

        await expect(raw('failed', true, true, null)).rejects.toThrow(/check constraint/);
        await expect(raw('succeeded', true, false, null)).rejects.toThrow(/check constraint/);
        await expect(raw('running', false, false, null)).rejects.toThrow(/check constraint/);
        await expect(raw('queued', false, false, 'error')).rejects.toThrow(/check constraint/);
        await raw('running', true, false, null);
        await raw('failed', true, true, 'boom');
    });

    it('detaches jobs from deleted repositories and runs, and deletes them with their owner', async () => {
        const { pool, ownerId, repositoryId, runId } = await migratedWithUsers();
        const job = await pool.query(
            `INSERT INTO ingestion_jobs (owner_user_id, github_owner, github_repo, status, started_at, completed_at, repository_id, analysis_run_id)
             VALUES ($1, 'legacy', 'repo', 'succeeded', now(), now(), $2, $3) RETURNING id`,
            [ownerId, repositoryId, runId]
        );

        await pool.query('DELETE FROM analysis_runs WHERE id = $1', [runId]);
        await pool.query('DELETE FROM repositories WHERE id = $1', [repositoryId]);

        const detached = await pool.query('SELECT repository_id, analysis_run_id FROM ingestion_jobs WHERE id = $1', [
            job.rows[0].id,
        ]);
        expect(detached.rows).toEqual([{ repository_id: null, analysis_run_id: null }]);

        await pool.query('DELETE FROM users WHERE id = $1', [ownerId]);
        expect((await pool.query('SELECT count(*)::int AS n FROM ingestion_jobs')).rows[0].n).toBe(0);
    });

    it('rolls back cleanly and can be re-applied', async () => {
        const { pool, applyMigration, applySqlFile } = await schemaThrough003();
        await seedLegacyData(pool);
        const before = await snapshotLegacyTables(pool);

        await applyMigration('004_ingestion_jobs.sql');
        await applySqlFile('rollback/004_ingestion_jobs.down.sql');

        expect(await tableExists(pool, 'ingestion_jobs')).toBe(false);
        expect(await snapshotLegacyTables(pool)).toEqual(before);

        await applyMigration('004_ingestion_jobs.sql');
        expect(await tableExists(pool, 'ingestion_jobs')).toBe(true);
    });
});

describe.skipIf(!TEST_DATABASE_URL)('migration 006 code chunk search vectors (PostgreSQL)', () => {
    let schema: TestSchema | undefined;

    afterEach(async () => {
        await schema?.dispose();
        schema = undefined;
    });

    const MIGRATION = '006_code_chunk_search_vector.sql';
    const ROLLBACK = 'rollback/006_code_chunk_search_vector.down.sql';
    // Every code_chunks column that existed before 006.
    const CHUNK_COLUMNS =
        'id, repository_file_id, analysis_run_id, chunk_index, start_line, end_line, content, content_sha256, embedding, metadata, created_at';

    async function schemaThrough005() {
        schema = await createTestSchema({
            migrations: [
                '001_initial_schema.sql',
                '002_allow_pending_content_hashes.sql',
                '003_persistent_code_intelligence.sql',
                '004_ingestion_jobs.sql',
                '005_assistant_conversations.sql',
            ],
        });
        return schema;
    }

    const chunkRows = (pool: TestSchema['pool']) =>
        pool.query(`SELECT ${CHUNK_COLUMNS} FROM code_chunks ORDER BY id`).then((result) => result.rows);
    const vectorOf = (pool: TestSchema['pool'], id: string) =>
        pool.query('SELECT search_vector::text AS v FROM code_chunks WHERE id = $1', [id]).then((result) => result.rows[0].v as string);

    async function addChunk(pool: TestSchema['pool'], seeded: { runId: string; fileA: { id: string } }, index: number, content: string) {
        const result = await pool.query(
            `INSERT INTO code_chunks (repository_file_id, analysis_run_id, chunk_index, start_line, end_line, content, content_sha256)
             VALUES ($1, $2, $3, 1, 1, $4, 'h') RETURNING id`,
            [seeded.fileA.id, seeded.runId, index, content]
        );
        return result.rows[0].id as string;
    }

    it('backfills every existing chunk and changes no existing column or row', async () => {
        const { pool, applyMigration } = await schemaThrough005();
        const seeded = await seedLegacyData(pool);
        await addChunk(pool, seeded, 1, 'export class XMLHttpRequestHandler { parseJSON2(value_id: string) {} }');
        const before = await snapshotLegacyTables(pool);
        const chunksBefore = await chunkRows(pool);

        await applyMigration(MIGRATION);

        expect(await chunkRows(pool)).toEqual(chunksBefore);
        const { code_chunks: _withVectors, ...rest } = await snapshotLegacyTables(pool);
        const { code_chunks: _without, ...restBefore } = before;
        expect(rest).toEqual(restBefore);

        const vectors = await pool.query(
            'SELECT count(*)::int AS total, count(*) FILTER (WHERE search_vector = code_chunk_search_vector(content))::int AS matching FROM code_chunks'
        );
        expect(vectors.rows[0]).toEqual({ total: 2, matching: 2 });
        const column = await pool.query(
            "SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'code_chunks' AND column_name = 'search_vector'"
        );
        expect(column.rows[0].is_nullable).toBe('NO');
    });

    it('stores the identifier-split vector the search used to build per query', async () => {
        const { pool, applyMigration } = await schemaThrough005();
        await applyMigration(MIGRATION);
        const seeded = await seedLegacyData(pool);
        const id = await addChunk(pool, seeded, 1, 'export class XMLHttpRequestHandler { parseJSON2(value_id: string) {} }');

        const vector = await vectorOf(pool, id);
        for (const token of ["'xmlhttprequesthandler'", "'xml'", "'http'", "'request'", "'handler'", "'parsejson2'", "'parse'", "'json'", "'2'", "'value'", "'id'"]) {
            expect(vector, token).toContain(token);
        }
        // Only the first 200,000 characters are indexed.
        const longId = await addChunk(pool, seeded, 2, `${'a '.repeat(100_000)}beyondTheLimit`);
        expect(await vectorOf(pool, longId)).not.toContain('beyond');
    });

    it('fills a missing vector, keeps a supplied one, and recomputes on content change', async () => {
        const { pool, applyMigration } = await schemaThrough005();
        await applyMigration(MIGRATION);
        const seeded = await seedLegacyData(pool);

        // A writer that does not know the column (filled by the trigger).
        const filled = await addChunk(pool, seeded, 1, 'function fetchUserProfile() {}');
        expect(await vectorOf(pool, filled)).toContain("'profile'");

        // Copy-forward supplies the stored vector; it is kept as given.
        const copied = await pool.query(
            `INSERT INTO code_chunks (repository_file_id, analysis_run_id, chunk_index, start_line, end_line, content, content_sha256, search_vector)
             SELECT repository_file_id, analysis_run_id, 9, start_line, end_line, content, content_sha256, search_vector
             FROM code_chunks WHERE id = $1 RETURNING id`,
            [filled]
        );
        expect(await vectorOf(pool, copied.rows[0].id)).toBe(await vectorOf(pool, filled));

        // Changing content recomputes the vector.
        await pool.query("UPDATE code_chunks SET content = 'const renamedThing = 1;' WHERE id = $1", [filled]);
        const updated = await vectorOf(pool, filled);
        expect(updated).toContain("'renamed'");
        expect(updated).not.toContain("'profile'");

        // The column cannot be emptied.
        await expect(pool.query('UPDATE code_chunks SET search_vector = NULL WHERE id = $1', [filled])).rejects.toMatchObject({ code: '23502' });
    });

    it('rolls back to the exact previous rows and can be re-applied', async () => {
        const { pool, applyMigration, applySqlFile } = await schemaThrough005();
        const seeded = await seedLegacyData(pool);
        await addChunk(pool, seeded, 1, 'export const value = 1;');
        const chunksBefore = await chunkRows(pool);

        await applyMigration(MIGRATION);
        await applySqlFile(ROLLBACK);

        const remaining = await pool.query(
            `SELECT
                (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'code_chunks' AND column_name = 'search_vector') AS columns,
                (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = current_schema() AND p.proname IN ('code_chunk_search_vector', 'code_chunks_fill_search_vector')) AS functions,
                (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = 'code_chunks'::regclass AND NOT tgisinternal) AS triggers,
                (SELECT count(*)::int FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'code_chunks_analysis_run_idx') AS indexes`
        );
        expect(remaining.rows[0]).toEqual({ columns: 0, functions: 0, triggers: 0, indexes: 0 });
        expect(await chunkRows(pool)).toEqual(chunksBefore);

        // The rollback is safe to run twice, and the migration re-applies.
        await applySqlFile(ROLLBACK);
        await applyMigration(MIGRATION);
        expect((await pool.query('SELECT count(*)::int AS n FROM code_chunks WHERE search_vector = code_chunk_search_vector(content)')).rows[0].n).toBe(2);
    });
});
