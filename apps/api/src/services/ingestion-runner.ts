
import type { Pool } from 'pg';
import {
    claimNextJob,
    completeJob,
    failJob,
    recordJobProgress,
    releaseJob,
    type IngestionJob,
    type JobProgressState,
} from './ingestion-jobs.js';
import { describeError } from '../http/errors.js';
import { ProgressRecorder } from './ingestion-progress.js';
import { ingestRepository, type IngestionProgressEvent } from './repository-ingestion.js';

/** The part of `ingestRepository` the runner depends on (injectable for tests). */
export type IngestFunction = (
    pool: Pool,
    input: { ownerUserId: string; owner: string; repo: string },
    options: { onProgress: (event: IngestionProgressEvent) => void; signal?: AbortSignal }
) => Promise<{ repositoryId: string; analysisRunId: string }>;

export interface IngestionRunnerOptions {
    pool: Pool;
    ingest?: IngestFunction;
    /** How often to look for queued jobs when idle. `wake()` skips the wait. */
    pollIntervalMs?: number;
    progressThrottleMs?: number;
    /** Progress writer (injectable for tests). */
    writeProgress?: (pool: Pool, jobId: string, state: JobProgressState) => Promise<void>;
    log?: Pick<Console, 'info' | 'warn' | 'error'>;
    /**
     * Waits between attempts to record a job's final status. A transient
     * database error would otherwise leave the job `running` (and the UI
     * polling it) until the next restart.
     */
    finalStatusRetryDelaysMs?: readonly number[];
}

export type RunnerStopOutcome = 'idle' | 'drained' | 'timed_out';

export interface RunnerStopResult {
    outcome: RunnerStopOutcome;
    /** The job still running when `outcome` is `timed_out`. */
    activeJobId: string | null;
}

export interface IngestionRunner {
    start(): void;
    /** Checks for queued jobs immediately instead of waiting for the next poll. */
    wake(): void;
    /**
     * Stops claiming jobs and waits for the active job (including its final
     * status write) to finish. Never cancels an ingestion: on timeout the job
     * keeps running and `timed_out` is returned; the caller must then keep
     * the pool open (see shutdown.ts).
     */
    stop(options?: { timeoutMs?: number }): Promise<RunnerStopResult>;
    readonly activeJobId: string | null;
}

/**
 * Runs queued ingestion jobs one at a time inside the API process.
 */
export function createIngestionRunner(options: IngestionRunnerOptions): IngestionRunner {
    const {
        pool,
        ingest = ingestRepository,
        pollIntervalMs = 2_000,
        progressThrottleMs = 1_000,
        writeProgress = recordJobProgress,
        log = console,
        finalStatusRetryDelaysMs = [250, 1_000, 4_000],
    } = options;

    let started = false;
    let stopping = false;
    let activeJobId: string | null = null;
    let loopPromise: Promise<void> = Promise.resolve();
    let wakeUp: (() => void) | null = null;
    // Set by wake() at any time, including while a claim is in flight, so a
    // job queued during an empty claim is not left waiting a full poll.
    let wakePending = false;

    const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
            // A stop() or wake() that arrived while a claim was in flight had
            // no sleep to interrupt; honour it now instead of sleeping a full
            // poll interval (which made stop() wait that long).
            if (stopping || wakePending) {
                wakePending = false;
                resolve();
                return;
            }

            const timer = setTimeout(done, ms);

            function done() {
                clearTimeout(timer);
                wakeUp = null;
                resolve();
            }

            wakeUp = done;
        });

    // Aborted only when stop() times out, so GitHub retry waits cannot keep
    // a job alive after shutdown has given up on it.
    let jobAbort = new AbortController();

    async function runJob(job: IngestionJob): Promise<void> {
        jobAbort = new AbortController();
        const recorder = new ProgressRecorder((state) => writeProgress(pool, job.id, state), {
            throttleMs: progressThrottleMs,
            log,
            jobId: job.id,
        });

        let failure: unknown = null;
        let result: { repositoryId: string; analysisRunId: string } | null = null;

        try {
            result = await ingest(
                pool,
                { ownerUserId: job.ownerUserId, owner: job.githubOwner, repo: job.githubRepo },
                { onProgress: (event) => recorder.record(event), signal: jobAbort.signal }
            );
        } catch (error) {
            failure = error;
        }

        // Every pending progress write lands before the final status write.
        await recorder.flush();

        const state = recorder.snapshot;
        const finalState: JobProgressState = {
            phase: state.phase,
            progress: recorder.writeFailures > 0
                ? { ...state.progress, writeFailures: recorder.writeFailures }
                : state.progress,
            // In-memory ids are authoritative even if their progress write failed.
            repositoryId: result?.repositoryId ?? state.repositoryId,
            analysisRunId: result?.analysisRunId ?? state.analysisRunId,
        };

        const writeFinalStatus = () =>
            failure === null
                ? completeJob(pool, job.id, finalState)
                : failJob(pool, job.id, {
                      ...finalState,
                      errorSummary: failure instanceof Error ? failure.message : String(failure),
                  });

        for (let attempt = 0; ; attempt++) {
            try {
                await writeFinalStatus();
                return;
            } catch (error) {
                const delay = finalStatusRetryDelaysMs[attempt];
                if (delay === undefined) {
                    // The job stays `running`; restart recovery will mark it
                    // failed. It is never reported as succeeded without this write.
                    log.error(
                        `Failed to record the final status of ingestion job ${job.id} after ${attempt + 1} attempts:`,
                        describeError(error)
                    );
                    return;
                }
                log.warn(`Retrying the final status write for ingestion job ${job.id}:`, describeError(error));
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
        }
    }

    async function loop(): Promise<void> {
        while (!stopping) {
            let job: IngestionJob | null = null;
            // Any wake() from here on may concern a job this claim cannot see.
            wakePending = false;

            try {
                job = await claimNextJob(pool);
            } catch (error) {
                log.error('Failed to claim an ingestion job:', describeError(error));
            }

            if (job && stopping) {
                // Claimed while shutting down: hand it back untouched.
                await releaseJob(pool, job.id).catch((error) =>
                    log.error(`Failed to release ingestion job ${job!.id}:`, describeError(error))
                );
                break;
            }

            if (!job) {
                await sleep(pollIntervalMs);
                continue;
            }

            activeJobId = job.id;

            try {
                await runJob(job);
            } finally {
                activeJobId = null;
            }
        }
    }

    return {
        start() {
            if (started) {
                return;
            }

            started = true;
            loopPromise = loop().catch((error) => {
                log.error('Ingestion runner stopped unexpectedly:', describeError(error));
            });
        },

        wake() {
            wakePending = true;
            wakeUp?.();
        },

        async stop({ timeoutMs = 60_000 } = {}) {
            const wasActive = activeJobId !== null;
            stopping = true;
            wakeUp?.();

            if (!started) {
                return { outcome: 'idle', activeJobId: null };
            }

            let timer: NodeJS.Timeout | undefined;
            const finished = await Promise.race([
                loopPromise.then(() => true),
                new Promise<false>((resolve) => {
                    timer = setTimeout(() => resolve(false), timeoutMs);
                }),
            ]);
            clearTimeout(timer);

            if (!finished) {
                jobAbort.abort();
                return { outcome: 'timed_out', activeJobId };
            }

            return { outcome: wasActive ? 'drained' : 'idle', activeJobId: null };
        },

        get activeJobId() {
            return activeJobId;
        },
    };
}
