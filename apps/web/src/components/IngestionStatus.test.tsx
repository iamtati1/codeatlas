import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IngestionJob } from '../api/types';
import { makeJob, mockFetch } from '../test/fetch';
import { describeJob, IngestionStatus } from './IngestionStatus';

const job = (overrides: Record<string, unknown>) => makeJob(overrides) as IngestionJob;

describe('describeJob', () => {
  it('describes progress with counts, never percentages', () => {
    expect(describeJob(job({ status: 'queued' }))).toBe('Queued');
    expect(describeJob(job({ status: 'running', phase: 'fetching_repository' }))).toBe('Fetching repository from GitHub');
    expect(
      describeJob(job({ status: 'running', phase: 'processing_files', progress: { processed: 4, total: 10, downloaded: 2 } }))
    ).toBe('Downloading and analyzing files: 4 of 10 files examined, 2 downloaded');
    expect(describeJob(job({ status: 'running', phase: 'persisting' }))).toBe('Saving results');
    expect(describeJob(job({ status: 'succeeded' }))).toBe('Ingestion complete');
    expect(describeJob(job({ status: 'failed' }))).toBe('Ingestion failed');
  });
});

describe('IngestionStatus', () => {
  it('polls until the job finishes, then stops and reports it once', async () => {
    const sequence = [
      job({ status: 'running', phase: 'processing_files', progress: { processed: 1, total: 3, downloaded: 1 } }),
      job({ status: 'succeeded', phase: 'resolving_dependencies' }),
    ];
    const fetchMock = mockFetch(() => ({ status: 200, body: { job: sequence.shift() ?? sequence.at(-1) } }));
    const onFinished = vi.fn();

    render(<IngestionStatus job={job({ status: 'queued' })} onFinished={onFinished} pollIntervalMs={5} />);

    expect(screen.getByText('Queued')).toBeTruthy();
    expect(await screen.findByText('Ingestion complete')).toBeTruthy();
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));

    const calls = fetchMock.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fetchMock.mock.calls.length).toBe(calls);
    expect(onFinished).toHaveBeenCalledWith(expect.objectContaining({ status: 'succeeded' }));
  });

  it('shows the failure reason', async () => {
    mockFetch(() => ({ status: 200, body: { job: job({ status: 'failed', errorSummary: 'GitHub rate limit exceeded' }) } }));

    render(<IngestionStatus job={job({ status: 'running', phase: 'starting' })} pollIntervalMs={5} />);

    expect(await screen.findByText('GitHub rate limit exceeded')).toBeTruthy();
    expect(screen.getByText('Ingestion failed')).toBeTruthy();
  });

  it('keeps polling after a failed refresh', async () => {
    let calls = 0;
    mockFetch(() => (++calls === 1 ? new TypeError('offline') : { status: 200, body: { job: job({ status: 'succeeded' }) } }));

    render(<IngestionStatus job={job({ status: 'running', phase: 'starting' })} pollIntervalMs={5} />);

    expect(await screen.findByText('Ingestion complete')).toBeTruthy();
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('does not report or poll a job that had already finished', async () => {
    const fetchMock = mockFetch(() => ({ status: 500 }));
    const onFinished = vi.fn();

    render(<IngestionStatus job={job({ status: 'succeeded' })} onFinished={onFinished} pollIntervalMs={5} />);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(onFinished).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
