import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createTestSchema, MIGRATIONS, TEST_DATABASE_URL, type MigrationName, type TestSchema } from '../test-support/database.js';
import { ADOPTION_CHECKS } from './migration-checks.js';
import {
    adoptMigrations,
    DEFAULT_MIGRATIONS_DIR,
    discoverMigrations,
    getMigrationStatus,
    MIGRATION_LOCK_CLASS,
    MigrationError,
    MigrationLockError,
    parseMigrationFile,
    runMigrations,
} from './migrations.js';

const quiet = { log: () => undefined, warn: () => undefined };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const tempDirs: string[] = [];
async function migrationsDir(files: Record<string, string>, copy: string[] = []): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), 'codeatlas-migrations-'));
    tempDirs.push(directory);
    for (const name of copy) await copyFile(path.join(DEFAULT_MIGRATIONS_DIR, name), path.join(directory, name));
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(directory, name), text);
    return directory;
}

afterAll(async () => {
    await Promise.all(tempDirs.map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('migration files', () => {
    it('discovers 001–006 in order, matching the test harness list, and leaves rollbacks alone', async () => {
        const files = await discoverMigrations();
        expect(files.map((file) => file.filename)).toEqual([...MIGRATIONS]);
        expect(files.map((file) => file.id)).toEqual(['001', '002', '003', '004', '005', '006']);
        for (const file of files) {
            expect(file.checksum).toBe(sha256(await readFile(path.join(DEFAULT_MIGRATIONS_DIR, file.filename), 'utf8')));
            expect(file.body).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
        }
        // PL/pgSQL BEGIN/END lines stay in the body.
        expect(files[2]!.body).toMatch(/^BEGIN$/m);
        expect(files[5]!.body).toMatch(/^END;$/m);
        expect(files[5]!.postCommit).toEqual(['ANALYZE code_chunks;']);
        // Every current migration can be verified for adoption.
        expect(Object.keys(ADOPTION_CHECKS)).toEqual(files.map((file) => file.id));
    });

    it('refuses files whose transaction structure it does not understand', () => {
        const parse = (text: string) => () => parseMigrationFile('009_x.sql', text);
        expect(parse('CREATE TABLE a (id int);')).toThrow(/exactly one "BEGIN;" line and one "COMMIT;"/);
        expect(parse('BEGIN;\nCREATE TABLE a (id int);\nCOMMIT;\nBEGIN;\nSELECT 1;\nCOMMIT;')).toThrow(/exactly one/);
        expect(parse('SELECT 1;\nBEGIN;\nSELECT 1;\nCOMMIT;')).toThrow(/only comments may come before/);
        expect(parse('BEGIN;\nSELECT 1;\nROLLBACK;\nCOMMIT;')).toThrow(/transaction control/);
        expect(parse('BEGIN;\nSELECT 1;\nCOMMIT;\nCREATE INDEX CONCURRENTLY i ON a (id);')).toThrow(/only "ANALYZE <table>;"/);
        expect(parse('BEGIN;\n\nCOMMIT;')).toThrow(/empty/);
        expect(parseMigrationFile('009_x.sql', '-- note\nBEGIN;\nSELECT 1;\nCOMMIT;\n\nANALYZE a;\n')).toEqual({ body: 'SELECT 1;', postCommit: ['ANALYZE a;'] });
    });

    it('refuses gaps, duplicates and stray files', async () => {
        const ok = 'BEGIN;\nSELECT 1;\nCOMMIT;\n';
        await expect(discoverMigrations(await migrationsDir({ '001_a.sql': ok, '003_c.sql': ok }))).rejects.toThrow(/expected 002, found 003_c.sql/);
        await expect(discoverMigrations(await migrationsDir({ '001_a.sql': ok, '001_b.sql': ok }))).rejects.toThrow(/share number 001/);
        await expect(discoverMigrations(await migrationsDir({ '001_a.sql': ok, 'notes.sql': ok }))).rejects.toThrow(/Unexpected .sql file/);
        const withRollbackDir = await migrationsDir({ '001_a.sql': ok });
        await mkdir(path.join(withRollbackDir, 'rollback'));
        await writeFile(path.join(withRollbackDir, 'rollback', '001_a.down.sql'), 'DROP TABLE everything;');
        expect((await discoverMigrations(withRollbackDir)).map((file) => file.filename)).toEqual(['001_a.sql']);
    });
});

describe.skipIf(!TEST_DATABASE_URL)('migration runner (PostgreSQL)', () => {
    const schemas: TestSchema[] = [];
    const schemaWith = async (migrations: readonly MigrationName[]) => {
        const schema = await createTestSchema({ migrations });
        schemas.push(schema);
        return schema;
    };
    afterEach(async () => {
        await Promise.all(schemas.splice(0).map((schema) => schema.dispose()));
    });

    const records = async (schema: TestSchema) =>
        (await schema.pool.query('SELECT id, filename, checksum_sha256, method, execution_ms, applied_by = current_user AS by_current_user FROM schema_migrations ORDER BY id')).rows;
    const tableExists = async (schema: TestSchema, name: string) =>
        (await schema.pool.query(`SELECT to_regclass(quote_ident(current_schema()) || '.' || $1) IS NOT NULL AS exists`, [name])).rows[0].exists as boolean;
    const failedChecks = async (schema: TestSchema, id: string) => {
        const failed: string[] = [];
        for (const check of ADOPTION_CHECKS[id]!) {
            if ((await schema.pool.query(`SELECT (${check.sql}) AS ok`)).rows[0].ok !== true) failed.push(check.description);
        }
        return failed;
    };

    it('applies every migration to a fresh schema, in order, and records each one', async () => {
        const schema = await schemaWith([]);
        const files = await discoverMigrations();

        const result = await runMigrations(schema.pool, { log: quiet });

        expect(result.applied).toEqual([...MIGRATIONS]);
        expect(result.schema).toBe(schema.schema);
        const rows = await records(schema);
        expect(rows.map((row) => row.id)).toEqual(['001', '002', '003', '004', '005', '006']);
        for (const [index, row] of rows.entries()) {
            expect(row).toMatchObject({ filename: files[index]!.filename, checksum_sha256: files[index]!.checksum, method: 'applied', by_current_user: true });
            expect(row.execution_ms).toBeGreaterThanOrEqual(0);
        }
        // The runner's result matches the migrations' real effects.
        for (const id of Object.keys(ADOPTION_CHECKS)) expect(await failedChecks(schema, id)).toEqual([]);
    });

    it('is a no-op when run again: nothing is executed or recorded twice', async () => {
        const schema = await schemaWith([]);
        await runMigrations(schema.pool, { log: quiet });
        const before = (await schema.pool.query('SELECT id, applied_at FROM schema_migrations ORDER BY id')).rows;

        expect((await runMigrations(schema.pool, { log: quiet })).applied).toEqual([]);
        expect((await runMigrations(schema.pool, { log: quiet })).applied).toEqual([]);
        expect((await schema.pool.query('SELECT id, applied_at FROM schema_migrations ORDER BY id')).rows).toEqual(before);
        const status = await getMigrationStatus(schema.pool);
        expect(status).toMatchObject({ pending: [], problems: [], needsAdoption: false, trackingTableExists: true });
    });

    it('previews pending migrations without changing anything', async () => {
        const schema = await schemaWith([]);
        const status = await getMigrationStatus(schema.pool);
        expect(status).toMatchObject({ trackingTableExists: false, applied: [], problems: [], needsAdoption: false });
        expect(status.pending.map((file) => file.filename)).toEqual([...MIGRATIONS]);
        expect(await tableExists(schema, 'schema_migrations')).toBe(false);
        expect(await tableExists(schema, 'users')).toBe(false);
    });

    it('refuses to run while another run holds the lock, and never runs twice concurrently', async () => {
        const schema = await schemaWith([]);
        const holder = await schema.pool.connect();
        try {
            await holder.query('SELECT pg_advisory_lock($1, hashtext(current_schema()))', [MIGRATION_LOCK_CLASS]);
            await expect(runMigrations(schema.pool, { log: quiet })).rejects.toBeInstanceOf(MigrationLockError);
            await expect(adoptMigrations(schema.pool, { through: '001', confirm: true })).rejects.toBeInstanceOf(MigrationLockError);
            expect(await tableExists(schema, 'schema_migrations')).toBe(false);
        } finally {
            await holder.query('SELECT pg_advisory_unlock($1, hashtext(current_schema()))', [MIGRATION_LOCK_CLASS]);
            holder.release();
        }

        const results = await Promise.allSettled([runMigrations(schema.pool, { log: quiet }), runMigrations(schema.pool, { log: quiet })]);
        for (const result of results) {
            if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(MigrationLockError);
        }
        const applied = results.flatMap((result) => (result.status === 'fulfilled' ? result.value.applied : []));
        expect(applied.sort()).toEqual([...MIGRATIONS]);
        expect((await records(schema)).map((row) => row.id)).toEqual(['001', '002', '003', '004', '005', '006']);
    });

    it('stops at a failing migration, rolls it back with its record, and resumes once it is fixed', async () => {
        const schema = await schemaWith([]);
        const directory = await migrationsDir(
            {
                '003_broken.sql': 'BEGIN;\nCREATE TABLE half_done (id int);\nSELECT 1 / 0;\nCOMMIT;\n',
                '004_after.sql': 'BEGIN;\nCREATE TABLE after_broken (id int);\nCOMMIT;\n',
            },
            ['001_initial_schema.sql', '002_allow_pending_content_hashes.sql']
        );

        const failure = await runMigrations(schema.pool, { directory, log: quiet }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(MigrationError);
        expect(failure).toMatchObject({ migration: '003_broken.sql', code: '22012' });
        expect((failure as Error).message).toMatch(/^003_broken.sql failed \[22012\]: division by zero/);
        expect((failure as Error).message).toMatch(/2 migration\(s\) applied before it stay applied/);
        expect((await records(schema)).map((row) => row.id)).toEqual(['001', '002']);
        expect(await tableExists(schema, 'half_done')).toBe(false);
        expect(await tableExists(schema, 'after_broken')).toBe(false);

        // Recovery: fix the file (it was never recorded, so it may change) and run again.
        await writeFile(path.join(directory, '003_broken.sql'), 'BEGIN;\nCREATE TABLE half_done (id int);\nINSERT INTO half_done VALUES (1);\nCOMMIT;\n');
        expect((await runMigrations(schema.pool, { directory, log: quiet })).applied).toEqual(['003_broken.sql', '004_after.sql']);
        expect((await runMigrations(schema.pool, { directory, log: quiet })).applied).toEqual([]);
        expect((await schema.pool.query('SELECT count(*)::int AS n FROM half_done')).rows[0].n).toBe(1);
        expect((await records(schema)).map((row) => `${row.id}:${row.method}`)).toEqual(['001:applied', '002:applied', '003:applied', '004:applied']);
    });

    it('refuses to run when an applied migration file was edited', async () => {
        const schema = await schemaWith([]);
        const directory = await migrationsDir({ '001_a.sql': 'BEGIN;\nCREATE TABLE a (id int);\nCOMMIT;\n' });
        await runMigrations(schema.pool, { directory, log: quiet });
        await writeFile(path.join(directory, '001_a.sql'), 'BEGIN;\nCREATE TABLE a (id bigint);\nCOMMIT;\n');
        await writeFile(path.join(directory, '002_b.sql'), 'BEGIN;\nCREATE TABLE b (id int);\nCOMMIT;\n');

        const status = await getMigrationStatus(schema.pool, { directory });
        expect(status.problems).toEqual(['001_a.sql has changed since it was applied. Applied migrations must not be edited; add a new migration instead.']);
        await expect(runMigrations(schema.pool, { directory, log: quiet })).rejects.toThrow(/Not applying migrations:\n- 001_a.sql has changed/);
        expect(await tableExists(schema, 'b')).toBe(false);
    });

    describe('adopting an existing database', () => {
        it('refuses "up" on an untracked CodeAtlas schema, then adopts 001–006 explicitly, idempotently, without running them', async () => {
            // Migrations applied by hand, as on codeatlas_dev.
            const schema = await schemaWith(MIGRATIONS);
            await schema.pool.query("INSERT INTO users (email) VALUES ('existing@example.test')");

            const status = await getMigrationStatus(schema.pool);
            expect(status).toMatchObject({ needsAdoption: true, trackingTableExists: false, applied: [] });
            await expect(runMigrations(schema.pool, { log: quiet })).rejects.toThrow(/already has CodeAtlas tables but no migration records/);
            expect(await tableExists(schema, 'schema_migrations')).toBe(false);

            // Without --confirm: verification only.
            const preview = await adoptMigrations(schema.pool, { through: '006', confirm: false });
            expect(preview).toMatchObject({ confirmed: false, adopted: [...MIGRATIONS], alreadyRecorded: [] });
            expect(await tableExists(schema, 'schema_migrations')).toBe(false);

            const adopted = await adoptMigrations(schema.pool, { through: '006', confirm: true });
            expect(adopted).toMatchObject({ confirmed: true, adopted: [...MIGRATIONS] });
            const files = await discoverMigrations();
            expect(await records(schema)).toEqual(
                files.map((file) => ({ id: file.id, filename: file.filename, checksum_sha256: file.checksum, method: 'adopted', execution_ms: null, by_current_user: true }))
            );

            // Idempotent, and nothing left to apply. Application data is untouched.
            expect(await adoptMigrations(schema.pool, { through: '006', confirm: true })).toMatchObject({ adopted: [], alreadyRecorded: [...MIGRATIONS] });
            expect((await runMigrations(schema.pool, { log: quiet })).applied).toEqual([]);
            expect((await schema.pool.query('SELECT email FROM users')).rows).toEqual([{ email: 'existing@example.test' }]);
        });

        it('adopts a database that is behind, then applies only the remaining migrations', async () => {
            const schema = await schemaWith(MIGRATIONS.slice(0, 5));
            await expect(adoptMigrations(schema.pool, { through: '006', confirm: true })).rejects.toThrow(/Refusing to adopt/);
            expect(await tableExists(schema, 'schema_migrations')).toBe(false);

            await adoptMigrations(schema.pool, { through: '005', confirm: true });
            expect((await runMigrations(schema.pool, { log: quiet })).applied).toEqual(['006_code_chunk_search_vector.sql']);
            expect((await records(schema)).map((row) => `${row.id}:${row.method}`)).toEqual([
                '001:adopted',
                '002:adopted',
                '003:adopted',
                '004:adopted',
                '005:adopted',
                '006:applied',
            ]);
        });

        it('refuses an incomplete or altered schema, naming what is missing, and records nothing', async () => {
            const schema = await schemaWith(MIGRATIONS);
            await schema.pool.query('DROP TRIGGER code_chunks_fill_search_vector ON code_chunks');
            await schema.pool.query('ALTER TABLE repository_files ALTER COLUMN content_sha256 SET NOT NULL');

            const error = (await adoptMigrations(schema.pool, { through: '006', confirm: true }).catch((caught: unknown) => caught)) as Error;
            expect(error).toBeInstanceOf(MigrationError);
            expect(error.message).toMatch(/Refusing to adopt: .* does not match migrations 001–006\. Nothing was recorded\./);
            expect(error.message).toContain('002_allow_pending_content_hashes.sql:\n    - column repository_files.content_sha256 exists and allows NULL');
            expect(error.message).toContain('006_code_chunk_search_vector.sql:\n    - trigger code_chunks_fill_search_vector on code_chunks is enabled and calls code_chunks_fill_search_vector()');
            expect(await tableExists(schema, 'schema_migrations')).toBe(false);

            // A database with only a few of the tables is not treated as migrated either.
            const sparse = await schemaWith([]);
            await sparse.pool.query('CREATE TABLE users (id int); CREATE TABLE repositories (id int)');
            await expect(adoptMigrations(sparse.pool, { through: '001', confirm: true })).rejects.toThrow(/Refusing to adopt/);
            await expect(adoptMigrations((await schemaWith([])).pool, { through: '001', confirm: false })).rejects.toThrow(/Refusing to adopt/);
        });

        it("detects each migration's own effects: a schema stopped just before it fails its checks", async () => {
            for (let applied = 0; applied < MIGRATIONS.length; applied++) {
                const schema = await schemaWith(MIGRATIONS.slice(0, applied));
                const id = String(applied + 1).padStart(3, '0');
                expect(await failedChecks(schema, id), `migration ${id}`).not.toEqual([]);
                if (applied > 0) expect(await failedChecks(schema, String(applied).padStart(3, '0'))).toEqual([]);
                await schema.dispose();
                schemas.pop();
            }
        });

        it('refuses to adopt unknown or unverifiable migrations', async () => {
            const schema = await schemaWith(MIGRATIONS);
            await expect(adoptMigrations(schema.pool, { through: '7', confirm: true })).rejects.toThrow(/three-digit/);
            await expect(adoptMigrations(schema.pool, { through: '009', confirm: true })).rejects.toThrow(/No migration 009 exists/);
            const directory = await migrationsDir({ '007_new.sql': 'BEGIN;\nSELECT 1;\nCOMMIT;\n' }, [...MIGRATIONS]);
            await expect(adoptMigrations(schema.pool, { directory, through: '007', confirm: true })).rejects.toThrow(
                /Cannot adopt 007_new.sql: no schema verification is defined/
            );
        });
    });
});
