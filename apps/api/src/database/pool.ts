import { Pool } from 'pg';
import { describeError } from '../http/errors.js';

export interface DatabasePoolOptions {
    connectionString: string;
    max?: number;
    log?: Pick<Console, 'error'>;
}

/**
 * The API's connection pool.
 *
 * An idle pooled connection can be closed by the server (PostgreSQL
 * restart, admin termination, network loss). `pg` reports that as an
 * 'error' event on the pool; with no listener, Node treats it as an
 * uncaught exception and the whole API process exits. The listener logs a
 * bounded summary instead; the pool discards the broken client and opens a
 * new one on the next query.
 */
export function createDatabasePool({ connectionString, max = 10, log = console }: DatabasePoolOptions): Pool {
    const pool = new Pool({
        connectionString,
        max,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
    });
    attachPoolErrorHandler(pool, log);
    return pool;
}

export function attachPoolErrorHandler(pool: Pool, log: Pick<Console, 'error'> = console): void {
    pool.on('error', (error) => {
        log.error('Idle database connection failed and was discarded:', describeError(error));
    });
}
