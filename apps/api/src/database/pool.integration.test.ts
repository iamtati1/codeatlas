import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { TEST_DATABASE_URL } from '../test-support/database.js';
import { createDatabasePool } from './pool.js';

describe.skipIf(!TEST_DATABASE_URL)('database pool (PostgreSQL)', () => {
    it('survives the server closing an idle connection, logs a bounded summary, and reconnects', async () => {
        const log = { error: vi.fn() };
        const pool = createDatabasePool({ connectionString: TEST_DATABASE_URL!, max: 1, log });

        try {
            const pid = (await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

            // Terminate only this test's own idle backend.
            const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
            await admin.connect();
            await admin.query('SELECT pg_terminate_backend($1)', [pid]);
            await admin.end();

            await vi.waitFor(() => expect(log.error).toHaveBeenCalled());
            expect(log.error).toHaveBeenCalledWith(
                'Idle database connection failed and was discarded:',
                expect.stringMatching(/^error \[57P01\]: terminating connection/)
            );

            // The broken client was discarded; the next query gets a new one.
            expect((await pool.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
        } finally {
            await pool.end();
        }
    });
});
