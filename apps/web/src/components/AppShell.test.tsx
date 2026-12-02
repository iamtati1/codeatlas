import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { mockFetch } from '../test/fetch';
import { AppShell } from './AppShell';

const renderShell = (healthIntervalMs = 60_000) =>
  render(
    <MemoryRouter>
      <Routes>
        <Route element={<AppShell healthIntervalMs={healthIntervalMs} />}>
          <Route index element={<p>page</p>} />
        </Route>
      </Routes>
    </MemoryRouter>
  );

describe('AppShell', () => {
  it('names every navigation link, even when narrow screens hide the text', async () => {
    mockFetch(() => ({ status: 200, body: { status: 'ok' } }));
    renderShell();

    const nav = screen.getByRole('navigation', { name: 'Main' });
    for (const name of ['Overview', 'Repositories', 'Dependency graph (per repository)', 'AI assistant (per repository)']) {
      expect(nav.querySelector(`a[aria-label="${name}"]`), name).not.toBeNull();
    }
    await screen.findByText('API connected');
  });

  it('has no controls that do nothing', async () => {
    mockFetch(() => ({ status: 200, body: { status: 'ok' } }));
    renderShell();
    await screen.findByText('API connected');

    // Every remaining control is a link with a destination.
    expect(screen.queryAllByRole('button')).toEqual([]);
    for (const link of screen.getAllByRole('link')) expect(link.getAttribute('href')).toBeTruthy();
  });

  it('re-checks the API, so a stopped or restarted API is reflected without a reload', async () => {
    let up = true;
    mockFetch(() => (up ? { status: 200, body: { status: 'ok' } } : new TypeError('Failed to fetch')));
    renderShell(20);

    await screen.findByText('API connected');
    up = false;
    await screen.findByText('API offline');
    up = true;
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('API connected'));
  });
});
