import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { makeJob, makeRepository, mockFetch } from '../test/fetch';
import { DashboardPage, greeting, workspaceCounts } from './DashboardPage';

const run = (status: string) => ({ id: `run-${status}`, status, commitSha: 'abc', analyzerVersion: 'v', startedAt: null, completedAt: null, errorSummary: null });

const renderPage = () => render(<MemoryRouter><DashboardPage /></MemoryRouter>);

describe('DashboardPage', () => {
  it('shows real repository counts', async () => {
    mockFetch(() => ({
      status: 200,
      body: {
        repositories: [
          makeRepository({ id: 'a', latestRun: run('succeeded'), latestSucceededRun: run('succeeded') }),
          makeRepository({ id: 'b', latestRun: run('failed'), latestSucceededRun: run('succeeded') }),
          makeRepository({ id: 'c', latestRun: run('failed'), latestSucceededRun: null, activeJob: makeJob({ status: 'running' }) }),
          makeRepository({ id: 'd', latestRun: null, latestSucceededRun: null, activeJob: makeJob() }),
        ],
      },
    }));
    renderPage();

    const stat = (label: string) => screen.getByText(label).closest('.stat-card') as HTMLElement;
    expect(await within(stat('Repositories')).findByText('4')).toBeTruthy();
    expect(within(stat('Analyzed')).getByText('2')).toBeTruthy();
    expect(within(stat('Ingesting')).getByText('2')).toBeTruthy();
    // b failed with nothing queued; c failed but is being re-ingested.
    expect(within(stat('Needs attention')).getByText('1')).toBeTruthy();
    expect(screen.queryByText('No repositories yet.')).toBeNull();
    expect(screen.getByText('DONE')).toBeTruthy();
    expect(document.title).toBe('Overview · CodeAtlas');
  });

  it('explains what to do next when there are no repositories', async () => {
    mockFetch(() => ({ status: 200, body: { repositories: [] } }));
    renderPage();

    expect(await screen.findByText('No repositories yet.')).toBeTruthy();
    const stat = screen.getByText('Repositories', { selector: '.stat-label' }).closest('.stat-card') as HTMLElement;
    expect(within(stat).getByText('0')).toBeTruthy();
  });

  it('reports an unreachable API instead of empty numbers', async () => {
    mockFetch(() => new TypeError('Failed to fetch'));
    renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not load your repositories.');
    expect(alert.textContent).toContain('Could not reach the CodeAtlas API');
    expect(alert.textContent).toContain('npm run dev');
  });

  it('greets by time of day and counts edge cases', () => {
    expect([greeting(3), greeting(9), greeting(14), greeting(20)]).toEqual(['Good evening.', 'Good morning.', 'Good afternoon.', 'Good evening.']);
    expect(workspaceCounts([])).toEqual({ repositories: 0, analyzed: 0, inProgress: 0, failed: 0 });
  });
});
