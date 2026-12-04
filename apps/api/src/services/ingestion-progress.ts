
import { describeError } from '../http/errors.js';
import type { IngestionProgressEvent } from './repository-ingestion.js';
import type { JobProgressState } from './ingestion-jobs.js';

export type ProgressWriter = (state: JobProgressState) => Promise<void>;

export interface ProgressRecorderOptions {
    /** Minimum interval between `processing_files` writes. */
    throttleMs?: number;
    now?: () => number;
    log?: Pick<Console, 'error'>;
    /** For log messages only. */
    jobId?: string;
}

/**
 * Turns synchronous `onProgress` events into ordered, non-blocking writes.
 *
 * - `record()` is synchronous: it updates in-memory state and enqueues a
 *   write on a single serialized chain, so writes are applied strictly in
 *   order and ingestion never waits for them.
 * - Each write carries the state captured when it was enqueued. While a
 *   write is queued but not yet started, newer state is merged into it, so
 *   at most one write is in flight and one is pending; bursts collapse into
 *   one write instead of piling up.
 * - State is cumulative: once `run_created` is recorded, every later write
 *   carries the repository and run ids.
 * - `run_created` and phase changes always enqueue a write;
 *   `processing_files` only when the throttle interval has passed or the
 *   last file is reached. Throttled state is never lost: it is merged into
 *   the next write or written by `flush()`.
 * - A failed write is logged and counted; later writes still run.
 * - `flush()` writes any state not yet written and waits for the chain.
 */
export class ProgressRecorder {
    private readonly state: JobProgressState = {
        phase: null,
        progress: {},
        repositoryId: null,
        analysisRunId: null,
    };

    private chain: Promise<void> = Promise.resolve();
    /** The enqueued write that has not started yet, if any. */
    private pending: { state: JobProgressState } | null = null;
    private version = 0;
    private enqueuedVersion = 0;
    private lastFilesWriteAt = Number.NEGATIVE_INFINITY;
    private failures = 0;

    private readonly throttleMs: number;
    private readonly now: () => number;
    private readonly log: Pick<Console, 'error'>;

    constructor(
        private readonly writer: ProgressWriter,
        private readonly options: ProgressRecorderOptions = {}
    ) {
        this.throttleMs = options.throttleMs ?? 1_000;
        this.now = options.now ?? Date.now;
        this.log = options.log ?? console;
    }

    record(event: IngestionProgressEvent): void {
        this.state.phase = event.phase;

        if (event.phase === 'run_created') {
            this.state.repositoryId = event.repositoryId;
            this.state.analysisRunId = event.analysisRunId;
        }

        if (event.phase === 'processing_files') {
            this.state.progress = {
                processed: event.processed,
                total: event.total,
                downloaded: event.downloaded,
            };
        }

        this.version++;

        if (event.phase !== 'processing_files') {
            this.enqueueWrite();
            return;
        }

        const now = this.now();

        if (event.processed === event.total || now - this.lastFilesWriteAt >= this.throttleMs) {
            this.lastFilesWriteAt = now;
            this.enqueueWrite();
        }
    }

    /** A copy of the latest recorded state (ids are kept even if their write failed). */
    get snapshot(): JobProgressState {
        return {
            phase: this.state.phase,
            progress: { ...this.state.progress },
            repositoryId: this.state.repositoryId,
            analysisRunId: this.state.analysisRunId,
        };
    }

    get writeFailures(): number {
        return this.failures;
    }

    async flush(): Promise<void> {
        if (this.version > this.enqueuedVersion) {
            this.enqueueWrite();
        }

        await this.chain;
    }

    private enqueueWrite(): void {
        this.enqueuedVersion = this.version;
        const state = this.snapshot;

        if (this.pending) {
            this.pending.state = state;
            return;
        }

        const slot = { state };
        this.pending = slot;

        this.chain = this.chain.then(async () => {
            // Started: newer state now goes into a new write.
            this.pending = null;

            try {
                await this.writer(slot.state);
            } catch (error) {
                this.failures++;
                this.log.error(
                    `Failed to record ingestion progress${this.options.jobId ? ` for job ${this.options.jobId}` : ''}:`,
                    describeError(error)
                );
            }
        });
    }
}
