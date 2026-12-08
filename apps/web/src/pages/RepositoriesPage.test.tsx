import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { makeJob, makeRepository, mockFetch } from '../test/fetch';
import { RepositoriesPage } from './RepositoriesPage';

const renderPage = () =>
  render(
    <MemoryRouter>
      <RepositoriesPage pollIntervalMs={5} />
    </MemoryRouter>
  );

describe('RepositoriesPage', () => {
  it('shows a loading state, then an empty state', async () => {
    mockFetch(({ path }) =>
      path === '/api/v1/repositories' ? { status: 200, body: { repositories: [] } } : { status: 200, body: { jobs: [] } }
    );
    renderPage();

    expect(screen.getByText('Loading repositories…')).toBeTruthy();
    expect(await screen.findByText('No repositories yet')).toBeTruthy();
  });

  it('lists repositories with their analysis state and links to them', async () => {
    mockFetch(({ path }) =>
      path === '/api/v1/repositories'
        ? {
            status: 200,
            body: {
              repositories: [
                makeRepository({
                  latestRun: { id: 'r', status: 'succeeded', commitSha: 'abc', analyzerVersion: 'v', startedAt: null, completedAt: '2026-11-30T12:00:00.000Z', errorSummary: null },
                  latestSucceededRun: { id: 'r', status: 'succeeded', commitSha: 'abc', analyzerVersion: 'v', startedAt: null, completedAt: '2026-11-30T12:00:00.000Z', errorSummary: null },
                }),
              ],
            },
          }
        : { status: 200, body: { jobs: [] } }
    );
    renderPage();

    const link = await screen.findByRole('link', { name: /octocat\/hello-world/ });
    expect((link).getAttribute('href')).toBe('/repositories/11111111-1111-4111-8111-111111111111');
    expect(within(link).getByText('Succeeded')).toBeTruthy();
    expect(within(link).getByText(/^Analyzed /)).toBeTruthy();
  });

  it('shows an error with a working retry', async () => {
    let attempts = 0;
    mockFetch(({ path }) => {
      if (path === '/api/v1/repositories' && ++attempts === 1) {
        return { status: 500, body: { error: { code: 'internal_error', message: 'An unexpected error occurred.' } } };
      }
      return path === '/api/v1/repositories' ? { status: 200, body: { repositories: [] } } : { status: 200, body: { jobs: [] } };
    });
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toContain('An unexpected error occurred.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No repositories yet')).toBeTruthy();
  });

  it('shows an active ingestion after a reload and refreshes the list when it finishes', async () => {
    let finished = false;
    mockFetch(({ path }) => {
      if (path === '/api/v1/repositories') {
        return { status: 200, body: { repositories: finished ? [makeRepository()] : [] } };
      }
      if (path.startsWith('/api/v1/ingestions?')) {
        return { status: 200, body: { jobs: [makeJob({ status: 'running', phase: 'persisting' }), makeJob({ id: 'old', status: 'failed', errorSummary: 'x' })] } };
      }
      finished = true;
      return { status: 200, body: { job: makeJob({ status: 'succeeded' }) } };
    });
    renderPage();

    expect(await screen.findByText('Saving results')).toBeTruthy();
    expect(await screen.findByRole('link', { name: /octocat\/hello-world/ })).toBeTruthy();
    // Finished jobs from the history are not shown as in progress.
    expect(screen.queryByText('x')).toBeNull();
  });

  it('adds a newly ingested repository to the list when its job finishes, without a reload', async () => {
    let polls = 0;
    let repositoryListRequests = 0;
    mockFetch(({ method, path }) => {
      if (path === '/api/v1/repositories') {
        repositoryListRequests += 1;
        // The repository exists only once the job has finished.
        return { status: 200, body: { repositories: polls >= 2 ? [makeRepository()] : [] } };
      }
      if (path.startsWith('/api/v1/ingestions?')) return { status: 200, body: { jobs: [] } };
      if (method === 'POST' && path === '/api/v1/repositories/ingestions') {
        return { status: 202, body: { job: makeJob({ status: 'queued', phase: null }) } };
      }
      polls += 1;
      return { status: 200, body: { job: makeJob(polls >= 2 ? { status: 'succeeded' } : { status: 'running', phase: 'processing_files' }) } };
    });
    renderPage();

    expect(await screen.findByText('No repositories yet')).toBeTruthy();
    await userEvent.type(screen.getByPlaceholderText('octocat/hello-world'), 'octocat/hello-world');
    await userEvent.click(screen.getByRole('button', { name: /Ingest/ }));

    expect(await screen.findByText('Ingestion complete')).toBeTruthy();
    const link = await screen.findByRole('link', { name: /octocat\/hello-world/ });
    expect(link.getAttribute('href')).toBe('/repositories/11111111-1111-4111-8111-111111111111');
    expect(screen.queryByText('No repositories yet')).toBeNull();
    // Initial load plus exactly one refresh when the job finished.
    expect(repositoryListRequests).toBe(2);
  });
});
