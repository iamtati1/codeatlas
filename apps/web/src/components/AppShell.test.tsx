import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { mockFetch } from '../test/fetch';
import { AppShell } from './AppShell';

const REPO = '11111111-1111-4111-8111-111111111111';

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
    for (const name of ['Overview', 'Repositories', 'Dependency graph', 'AI assistant (per repository)']) {
      expect(nav.querySelector(`a[aria-label="${name}"]`), name).not.toBeNull();
    }
    await screen.findByText('API connected');
  });

  it('names the current section in the breadcrumb, and does not call an unknown page the overview', async () => {
    mockFetch(() => ({ status: 200, body: { status: 'ok' } }));
    const breadcrumbAt = async (path: string) => {
      const view = render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<AppShell healthIntervalMs={60_000} />}>
              <Route index element={<p>page</p>} />
              <Route path="repositories" element={<p>page</p>} />
              <Route path="*" element={<p>page</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      );
      await view.findByText('API connected');
      const text = view.container.querySelector('.breadcrumbs strong')?.textContent;
      view.unmount();
      return text;
    };

    expect(await breadcrumbAt('/')).toBe('Overview');
    expect(await breadcrumbAt('/repositories')).toBe('Repositories');
    expect(await breadcrumbAt('/graph')).toBe('Dependency graph');
    expect(await breadcrumbAt(`/repositories/${REPO}/dependencies`)).toBe('Dependency graph');
    expect(await breadcrumbAt(`/repositories/${REPO}/code`)).toBe('Repositories');
    expect(await breadcrumbAt('/no-such-page')).toBe('Not found');
  });

  it('makes Dependency graph a primary destination: the open repository’s graph, or the picker, with an active state', async () => {
    mockFetch(() => ({ status: 200, body: { status: 'ok' } }));
    const navAt = async (path: string) => {
      const view = render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<AppShell healthIntervalMs={60_000} />}>
              <Route path="*" element={<p>page</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      );
      await view.findByText('API connected');
      const nav = view.getByRole('navigation', { name: 'Main' });
      const graph = within(nav).getByRole('link', { name: 'Dependency graph' });
      const repositories = within(nav).getByRole('link', { name: 'Repositories' });
      const result = {
        href: graph.getAttribute('href'),
        graphActive: graph.classList.contains('active') && graph.getAttribute('aria-current') === 'page',
        repositoriesActive: repositories.classList.contains('active'),
      };
      view.unmount();
      return result;
    };

    // No repository open: the picker.
    expect(await navAt('/')).toEqual({ href: '/graph', graphActive: false, repositoriesActive: false });
    expect(await navAt('/repositories')).toEqual({ href: '/graph', graphActive: false, repositoriesActive: true });
    expect(await navAt('/graph')).toEqual({ href: '/graph', graphActive: true, repositoriesActive: false });
    // A repository open: straight into its graph.
    expect(await navAt(`/repositories/${REPO}/code`)).toEqual({ href: `/repositories/${REPO}/dependencies`, graphActive: false, repositoriesActive: true });
    expect(await navAt(`/repositories/${REPO}/dependencies?file=src%2Fa.ts`)).toEqual({
      href: `/repositories/${REPO}/dependencies`,
      graphActive: true,
      repositoriesActive: false,
    });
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
