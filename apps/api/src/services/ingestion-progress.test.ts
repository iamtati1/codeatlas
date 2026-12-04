
import { describe, expect, it, vi } from 'vitest';
import type { IngestionProgressEvent } from './repository-ingestion.js';
import type { JobProgressState } from './ingestion-jobs.js';
import { ProgressRecorder } from './ingestion-progress.js';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A writer whose writes take random time; records what landed, in order. */
function slowWriter(maxDelayMs = 6) {
    const landed: JobProgressState[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const writer = vi.fn(async (state: JobProgressState) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await delay(Math.random() * maxDelayMs);
        landed.push(state);
        inFlight--;
    });

    return { writer, landed, maxInFlight: () => maxInFlight };
}

const files = (processed: number, total: number, downloaded = processed): IngestionProgressEvent => ({
    phase: 'processing_files',
    processed,
    total,
    downloaded,
});

const SEQUENCE: IngestionProgressEvent[] = [
    { phase: 'fetching_repository' },
    { phase: 'run_created', repositoryId: 'repo-1', analysisRunId: 'run-1' },
    files(0, 5),
    files(1, 5),
    files(2, 5),
    files(3, 5),
    files(4, 5),
    files(5, 5),
    { phase: 'persisting' },
    { phase: 'resolving_dependencies' },
];

const PHASE_ORDER = SEQUENCE.map((event) => event.phase);

/** True if `phases` appear in the same relative order as in the recorded sequence. */
function inRecordedOrder(states: JobProgressState[]): boolean {
    const positions = states.map((state) => {
        const processed = state.progress.processed as number | undefined;
        return state.phase === 'processing_files'
            ? 2 + (processed ?? 0)
            : PHASE_ORDER.lastIndexOf(state.phase as IngestionProgressEvent['phase']);
    });

    return positions.every((position, index) => index === 0 || position >= positions[index - 1]!);
}

describe('ProgressRecorder', () => {
    it('applies writes one at a time and in recording order while ingestion keeps going', async () => {
        const { writer, landed, maxInFlight } = slowWriter();
        const recorder = new ProgressRecorder(writer, { throttleMs: 0 });

        for (const event of SEQUENCE) {
            recorder.record(event);
            await delay(Math.random() * 4);
        }
        await recorder.flush();

        expect(maxInFlight()).toBe(1);
        expect(inRecordedOrder(landed)).toBe(true);
        expect(landed.at(-1)).toEqual({
            phase: 'resolving_dependencies',
            progress: { processed: 5, total: 5, downloaded: 5 },
            repositoryId: 'repo-1',
            analysisRunId: 'run-1',
        });
    });

    it('never blocks the caller: record() returns before any write starts', async () => {
        const writer = vi.fn(async () => undefined);
        const recorder = new ProgressRecorder(writer);

        recorder.record({ phase: 'fetching_repository' });
        recorder.record({ phase: 'persisting' });

        expect(writer).not.toHaveBeenCalled();
        await recorder.flush();
        expect(writer).toHaveBeenCalled();
    });

    it('merges a burst into the pending write: at most one in flight and one pending', async () => {
        const { writer, landed } = slowWriter();
        const recorder = new ProgressRecorder(writer, { throttleMs: 0 });

        for (const event of SEQUENCE) {
            recorder.record(event);
        }
        await recorder.flush();

        // The whole synchronous burst collapses into a single write of the final state.
        expect(writer).toHaveBeenCalledTimes(1);
        expect(landed).toEqual([
            {
                phase: 'resolving_dependencies',
                progress: { processed: 5, total: 5, downloaded: 5 },
                repositoryId: 'repo-1',
                analysisRunId: 'run-1',
            },
        ]);
    });

    it('keeps the run ids in every write after run_created', async () => {
        const { writer, landed } = slowWriter();
        const recorder = new ProgressRecorder(writer, { throttleMs: 0 });

        recorder.record({ phase: 'fetching_repository' });
        await delay(10);
        recorder.record({ phase: 'run_created', repositoryId: 'repo-1', analysisRunId: 'run-1' });
        await delay(10);
        recorder.record({ phase: 'persisting' });
        await recorder.flush();

        expect(landed.map((state) => [state.phase, state.analysisRunId])).toEqual([
            ['fetching_repository', null],
            ['run_created', 'run-1'],
            ['persisting', 'run-1'],
        ]);
    });

    it('throttles file progress but always writes phase changes and the last file', async () => {
        let now = 0;
        const writer = vi.fn(async (_state: JobProgressState) => undefined);
        const recorder = new ProgressRecorder(writer, { throttleMs: 1_000, now: () => now });
        const settle = () => delay(0);

        recorder.record({ phase: 'fetching_repository' });
        await settle();
        recorder.record({ phase: 'run_created', repositoryId: 'repo-1', analysisRunId: 'run-1' });
        await settle();
        recorder.record(files(0, 100));
        await settle();
        for (let index = 1; index < 100; index++) {
            now += 5;
            recorder.record(files(index, 100));
            await settle();
        }
        recorder.record(files(100, 100));
        await recorder.flush();

        expect(writer.mock.calls.map(([state]) => [state.phase, state.progress.processed ?? null])).toEqual([
            ['fetching_repository', null],
            ['run_created', null],
            ['processing_files', 0],
            ['processing_files', 100],
        ]);
    });

    it('flush() writes throttled state that was never written, and nothing more', async () => {
        let now = 0;
        const writer = vi.fn(async (_state: JobProgressState) => undefined);
        const recorder = new ProgressRecorder(writer, { throttleMs: 1_000, now: () => now });

        recorder.record(files(0, 10));
        await delay(0);
        now += 10;
        recorder.record(files(3, 10, 2));
        await recorder.flush();

        expect(writer).toHaveBeenCalledTimes(2);
        expect(writer.mock.calls.at(-1)?.[0].progress).toEqual({ processed: 3, total: 10, downloaded: 2 });

        await recorder.flush();
        expect(writer).toHaveBeenCalledTimes(2);
    });

    it('logs and counts failed writes, keeps later writes, and keeps ids in memory', async () => {
        const log = { error: vi.fn() };
        const landed: JobProgressState[] = [];
        const writer = vi.fn(async (state: JobProgressState) => {
            if (state.phase === 'run_created') {
                throw new Error('database unavailable');
            }
            landed.push(state);
        });
        const recorder = new ProgressRecorder(writer, { log, jobId: 'job-1' });

        recorder.record({ phase: 'run_created', repositoryId: 'repo-1', analysisRunId: 'run-1' });
        await delay(0);
        recorder.record({ phase: 'persisting' });
        await recorder.flush();

        expect(recorder.writeFailures).toBe(1);
        expect(log.error).toHaveBeenCalledWith('Failed to record ingestion progress for job job-1:', 'Error: database unavailable');
        expect(landed).toEqual([
            { phase: 'persisting', progress: {}, repositoryId: 'repo-1', analysisRunId: 'run-1' },
        ]);
        expect(recorder.snapshot).toMatchObject({ repositoryId: 'repo-1', analysisRunId: 'run-1' });
    });
});
