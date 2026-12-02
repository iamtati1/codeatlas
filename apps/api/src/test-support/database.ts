
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

/**
 * PostgreSQL integration tests run only when TEST_DATABASE_URL points at a
 * dedicated test database. Each test file gets its own throwaway schema, so
 * tests never touch application data and can run in parallel.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

// CI sets REQUIRE_DATABASE_TESTS so a missing database fails the run
// instead of silently skipping every PostgreSQL suite.
if (process.env.REQUIRE_DATABASE_TESTS === 'true' && !TEST_DATABASE_URL) {
    throw new Error(
        'REQUIRE_DATABASE_TESTS is set but TEST_DATABASE_URL is not: the PostgreSQL integration tests cannot run.'
    );
}

export const MIGRATIONS = [
    '001_initial_schema.sql',
    '002_allow_pending_content_hashes.sql',
    '003_persistent_code_intelligence.sql',
    '004_ingestion_jobs.sql',
    '005_assistant_conversations.sql',
    '006_code_chunk_search_vector.sql',
] as const;

export type MigrationName = (typeof MIGRATIONS)[number];

const MIGRATIONS_URL = new URL('../../../../db/migrations/', import.meta.url);

export interface TestSchema {
    schema: string;
    /** Pool whose connections use the test schema as their search_path. */
    pool: pg.Pool;
    applyMigration(name: MigrationName): Promise<void>;
    applySqlFile(relativePath: string): Promise<void>;
    dispose(): Promise<void>;
}

export function readMigration(relativePath: string): Promise<string> {
    return readFile(new URL(relativePath, MIGRATIONS_URL), 'utf8');
}

export async function createTestSchema(
    options: { migrations?: readonly MigrationName[] } = {}
): Promise<TestSchema> {
    if (!TEST_DATABASE_URL) {
        throw new Error('TEST_DATABASE_URL is not set.');
    }

    const schema = `ca_test_${randomBytes(6).toString('hex')}`;
    const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });

    try {
        await ensurePgcrypto(admin);
        await admin.query(`CREATE SCHEMA ${schema}`);
    } catch (error) {
        await admin.end();
        throw error;
    }

    const pool = new pg.Pool({
        connectionString: TEST_DATABASE_URL,
        options: `-c search_path=${schema}`,
        max: 4,
    });

    const applySqlFile = async (relativePath: string) => {
        const client = await pool.connect();

        try {
            await client.query(await readMigration(relativePath));
        } catch (error) {
            // A failed multi-statement script leaves the session inside an
            // aborted transaction; clear it before returning the connection.
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    };

    const testSchema: TestSchema = {
        schema,
        pool,
        applyMigration: (name) => applySqlFile(name),
        applySqlFile,
        async dispose() {
            await pool.end();

            try {
                await admin.query(`DROP SCHEMA ${schema} CASCADE`);
            } finally {
                await admin.end();
            }
        },
    };

    try {
        for (const migration of options.migrations ?? MIGRATIONS) {
            await testSchema.applyMigration(migration);
        }
    } catch (error) {
        await testSchema.dispose();
        throw error;
    }

    return testSchema;
}

/**
 * Migration 001 runs `CREATE EXTENSION IF NOT EXISTS pgcrypto`. Creating it
 * once in `public` up front keeps concurrent test schemas from racing to
 * create it (or creating it inside a schema that is later dropped).
 */
async function ensurePgcrypto(admin: pg.Pool): Promise<void> {
    const existing = await admin.query("SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto'");

    if (existing.rowCount === 0) {
        await admin.query('CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public').catch(
            (error: { code?: string }) => {
                // 42710 / 23505: another test file created it concurrently.
                if (error.code !== '42710' && error.code !== '23505') {
                    throw error;
                }
            }
        );
    }
}
