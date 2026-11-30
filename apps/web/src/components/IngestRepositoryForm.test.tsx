import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { makeJob, mockFetch } from '../test/fetch';
import { IngestRepositoryForm } from './IngestRepositoryForm';

describe('IngestRepositoryForm', () => {
  it('rejects invalid input without calling the API', async () => {
    const fetchMock = mockFetch(() => ({ status: 500 }));
    render(<IngestRepositoryForm onQueued={vi.fn()} />);

    await userEvent.click(screen.getByRole('button', { name: /ingest/i }));

    expect((screen.getByRole('alert')).textContent).toContain('Enter a repository as owner/name or a GitHub URL.');
    expect((screen.getByRole('textbox')).getAttribute('aria-invalid')).toBe('true');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('queues a parsed GitHub URL and reports the job', async () => {
    const fetchMock = mockFetch(({ body }) => ({ status: 202, body: { job: makeJob(body as Record<string, unknown>) } }));
    const onQueued = vi.fn();
    render(<IngestRepositoryForm onQueued={onQueued} />);

    await userEvent.type(screen.getByRole('textbox'), 'https://github.com/octocat/hello-world.git');
    await userEvent.click(screen.getByRole('button', { name: /ingest/i }));

    expect(fetchMock.mock.calls[0]![1]?.body).toBe('{"owner":"octocat","repo":"hello-world"}');
    expect(onQueued).toHaveBeenCalledWith(expect.objectContaining({ owner: 'octocat', repo: 'hello-world' }), false);
    expect(((screen.getByRole('textbox')) as HTMLInputElement).value).toBe('');
  });

  it('shows and tracks the existing job when one is already in progress', async () => {
    mockFetch(({ method, path }) =>
      method === 'POST'
        ? { status: 409, body: { error: { code: 'ingestion_in_progress', message: 'busy', details: { jobId: 'job-7' } } } }
        : path === '/api/v1/ingestions/job-7'
          ? { status: 200, body: { job: makeJob({ id: 'job-7', status: 'running' }) } }
          : { status: 404 }
    );
    const onQueued = vi.fn();
    render(<IngestRepositoryForm onQueued={onQueued} />);

    await userEvent.type(screen.getByRole('textbox'), 'octocat/hello-world');
    await userEvent.click(screen.getByRole('button', { name: /ingest/i }));

    expect(await screen.findByText('octocat/hello-world is already being ingested.')).toBeTruthy();
    expect(onQueued).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-7' }), true);
  });

  it('shows API errors', async () => {
    mockFetch(() => ({ status: 401, body: { error: { code: 'unauthenticated', message: 'No identity.' } } }));
    render(<IngestRepositoryForm onQueued={vi.fn()} />);

    await userEvent.type(screen.getByRole('textbox'), 'octocat/hello-world');
    await userEvent.click(screen.getByRole('button', { name: /ingest/i }));

    expect((await screen.findByRole('alert')).textContent).toContain('no user identity configured');
  });
});
