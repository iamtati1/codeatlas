
import { describeError } from './http/errors.js';
import type { RunnerStopResult } from './services/ingestion-runner.js';

export interface ShutdownDependencies {
    /** Stops accepting HTTP requests; resolves once in-flight requests finish. */
    closeServer(): Promise<void>;
    runner: { stop(options: { timeoutMs: number }): Promise<RunnerStopResult> };
    /** Ends the database pool. Called only when nothing can still use it. */
    closePool(): Promise<void>;
    exit(code: number): void;
    timeoutMs: number;
    log?: Pick<Console, 'info' | 'warn' | 'error'>;
}

/**
 * Shutdown contract:
 *
 * 1. Stop accepting requests and stop the runner from claiming jobs.
 * 2. Wait up to `timeoutMs` for in-flight requests and the active ingestion
 *    job (including its final status write).
 * 3. If both finished, close the pool and exit 0.
 * 4. Otherwise exit 1 WITHOUT closing the pool. An ingestion cannot be
 *    cancelled, so the pool must never be closed under it; ending the
 *    process is what stops it. Its uncommitted transaction is rolled back
 *    by PostgreSQL, and the job and run, still `running`, are marked failed
 *    by recovery at the next startup.
 *
 * A second signal takes the forced path immediately.
 */
export function createShutdownHandler(dependencies: ShutdownDependencies): (signal: string) => Promise<void> {
    const { closeServer, runner, closePool, exit, timeoutMs, log = console } = dependencies;
    let shuttingDown = false;

    return async (signal) => {
        if (shuttingDown) {
            log.warn(`Received ${signal} again: exiting now without closing the database pool.`);
            exit(1);
            return;
        }

        shuttingDown = true;
        log.info(`Received ${signal}: shutting down (timeout ${timeoutMs} ms).`);

        const [serverClosed, runnerResult] = await Promise.all([
            withTimeout(
                closeServer().then(
                    () => true,
                    (error: unknown) => {
                        // Not listening (or already closed) means no requests remain.
                        log.warn('HTTP server close reported an error:', describeError(error));
                        return true;
                    }
                ),
                timeoutMs
            ),
            runner.stop({ timeoutMs }),
        ]);

        if (serverClosed && runnerResult.outcome !== 'timed_out') {
            try {
                await closePool();
            } catch (error) {
                log.error('Failed to close the database pool:', describeError(error));
                exit(1);
                return;
            }

            exit(0);
            return;
        }

        if (runnerResult.outcome === 'timed_out') {
            log.error(
                `Ingestion job ${runnerResult.activeJobId} was still running after ${timeoutMs} ms. ` +
                    'Exiting without closing the database pool; the job will be marked failed on the next start.'
            );
        }

        if (!serverClosed) {
            log.error(`HTTP requests were still in flight after ${timeoutMs} ms. Exiting without closing the database pool.`);
        }

        exit(1);
    };
}

async function withTimeout(promise: Promise<boolean>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;

    try {
        return await Promise.race([
            promise,
            new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
