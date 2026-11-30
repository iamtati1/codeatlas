import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { makeJob, makeRepository, mockFetch } from '../test/fetch';
import { RepositoryPage } from './RepositoryPage';

const ID = '11111111-1111-4111-8111-111111111111';

const renderAt = (id = ID) =>
  render(
    <MemoryRouter initialEntries={[`/repositories/${id}`]}>
      <Routes>
        <Route path="/repositories/:repositoryId" element={<RepositoryPage pollIntervalMs={5} />} />
      </Routes>
    </MemoryRouter>
  );

describe('RepositoryPage', () => {
  it('explains when a repository is not found (including other users’ repositories)', async () => {
    mockFetch(() => ({ status: 404, body: { error: { code: 'repository_not_found', message: 'Repository not found.' } } }));
    renderAt();

    expect(await screen.findByText('Repository not found')).toBeTruthy();
    expect((screen.getByRole('link', { name: /all repositories/i })).getAttribute('href')).toBe('/repositories');
  });

  it('shows the latest runs and re-ingests, following the job to completion', async () => {
    let state: 'idle' | 'queued' | 'done' = 'idle';
    mockFetch(({ method, path }) => {
      if (method === 'POST') {
        state = 'queued';
        return { status: 202, body: { job: makeJob({ id: 'job-2', status: 'queued', repositoryId: ID }) } };
      }
      if (path === '/api/v1/ingestions/job-2') {
        state = 'done';
        return { status: 200, body: { job: makeJob({ id: 'job-2', status: 'succeeded', repositoryId: ID }) } };
      }
      return {
        status: 200,
        body: makeRepository({
          latestRun: state === 'done'
            ? { id: 'r2', status: 'succeeded', commitSha: 'ffffffffff', analyzerVersion: 'v', startedAt: null, completedAt: '2026-11-30T13:00:00.000Z', errorSummary: null }
            : { id: 'r1', status: 'failed', commitSha: 'eeeeeeeeee', analyzerVersion: 'v', startedAt: null, completedAt: null, errorSummary: 'GitHub rate limit exceeded' },
          latestSucceededRun: state === 'done'
            ? { id: 'r2', status: 'succeeded', commitSha: 'ffffffffff', analyzerVersion: 'v', startedAt: null, completedAt: '2026-11-30T13:00:00.000Z', errorSummary: null }
            : null,
        }),
      };
    });
    renderAt();

    expect(await screen.findByRole('heading', { name: 'octocat/hello-world' })).toBeTruthy();
    expect(screen.getByText('None yet')).toBeTruthy();
    expect(screen.getByText('GitHub rate limit exceeded')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /re-ingest/i }));

    expect(await screen.findByText('Ingestion complete')).toBeTruthy();
    expect(await screen.findByText('fffffff')).toBeTruthy();

    // Once the job finishes, the page can re-ingest again.
    const button = await screen.findByRole('button', { name: /re-ingest/i });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
