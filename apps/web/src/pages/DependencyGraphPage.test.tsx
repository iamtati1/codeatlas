import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { makeRepository, mockFetch } from '../test/fetch';
import { DependencyGraphPage } from './DependencyGraphPage';

const RUN = { id: 'r', status: 'succeeded', commitSha: 'abc', analyzerVersion: 'v', startedAt: null, completedAt: '2026-12-08T12:00:00.000Z', errorSummary: null };

const renderPage = () =>
  render(
    <MemoryRouter>
      <DependencyGraphPage />
    </MemoryRouter>
  );

describe('DependencyGraphPage (no repository open)', () => {
  it('asks which repository to explore and opens an analyzed one straight in its graph', async () => {
    mockFetch(() => ({
      status: 200,
      body: {
        repositories: [
          makeRepository({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', fullName: 'acme/analyzed', latestRun: RUN, latestSucceededRun: RUN }),
          makeRepository({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', fullName: 'acme/new', latestRun: null, latestSucceededRun: null }),
        ],
      },
    }));
    renderPage();

    expect(screen.getByRole('heading', { name: 'Dependency graph' })).toBeTruthy();
    const list = await screen.findByRole('list', { name: 'Repositories' });
    const analyzed = within(list).getByRole('link', { name: /acme\/analyzed/ });
    expect(analyzed.getAttribute('href')).toBe('/repositories/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/dependencies');
    expect(within(analyzed).getByText('Open graph')).toBeTruthy();

    // Not analyzed yet: its overview, where an analysis can be started.
    const pending = within(list).getByRole('link', { name: /acme\/new/ });
    expect(pending.getAttribute('href')).toBe('/repositories/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect(within(pending).getByText(/Not analyzed yet/)).toBeTruthy();
    expect(within(pending).queryByText('Open graph')).toBeNull();
  });

  it('points to Repositories when there is nothing to graph yet', async () => {
    mockFetch(() => ({ status: 200, body: { repositories: [] } }));
    renderPage();

    expect(await screen.findByText('No repositories yet')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Repositories' }).getAttribute('href')).toBe('/repositories');
  });

  it('shows an error with a working retry', async () => {
    let attempts = 0;
    mockFetch(() =>
      ++attempts === 1
        ? { status: 500, body: { error: { code: 'internal_error', message: 'An unexpected error occurred.' } } }
        : { status: 200, body: { repositories: [] } }
    );
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toContain('An unexpected error occurred.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No repositories yet')).toBeTruthy();
  });
});
