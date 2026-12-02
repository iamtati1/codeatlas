import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { makeRepository, mockFetch, type MockRequest } from '../test/fetch';
import { RepositorySymbolsPage, searchSummary } from './RepositorySymbolsPage';

const ID = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT = { runId: 'run-1', commitSha: 'abcdef1234', completedAt: null, analyzerVersion: 'v1' };

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.search}</output>;
}

const renderAt = (search = '') =>
  render(
    <MemoryRouter initialEntries={[`/repositories/${ID}/symbols${search}`]}>
      <Routes>
        <Route path="/repositories/:repositoryId/symbols" element={<><RepositorySymbolsPage debounceMs={20} /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>
  );

const symbol = (qualifiedName: string, path = 'src/a.ts', startLine = 1) => ({
  path,
  name: qualifiedName.split('.').pop(),
  qualifiedName,
  kind: 'function',
  startLine,
  endLine: startLine + 1,
  signature: null,
  exportType: 'none',
});

function symbolsApi(handler: (params: URLSearchParams) => { status: number; body: unknown }) {
  const searches: URLSearchParams[] = [];
  mockFetch((request: MockRequest) => {
    const url = new URL(`http://x${request.path}`);
    if (url.pathname === `/api/v1/repositories/${ID}`) return { status: 200, body: makeRepository({ id: ID }) };
    searches.push(url.searchParams);
    return handler(url.searchParams);
  });
  return searches;
}

describe('RepositorySymbolsPage', () => {
  it('announces how many symbols matched, and titles the tab with the repository and section', async () => {
    symbolsApi((params) => ({
      status: 200,
      body: { snapshot: SNAPSHOT, symbols: params.get('q') === 'route' ? [symbol('Router.route')] : [symbol('a'), symbol('b')], nextCursor: params.get('q') ? null : 'next' },
    }));
    renderAt('?q=route&kind=function');

    const summary = await screen.findByText('1 symbol matching “route” (function)');
    expect(summary.getAttribute('role')).toBe('status');
    expect(document.title).toBe('octocat/hello-world · Symbols · CodeAtlas');
  });

  it('suggests what to try when nothing matches', async () => {
    symbolsApi(() => ({ status: 200, body: { snapshot: SNAPSHOT, symbols: [], nextCursor: null } }));
    renderAt('?q=zzz&kind=class');

    expect(await screen.findByText('No matching symbols')).toBeTruthy();
    expect(screen.getByText(/Try a shorter part of the name, or All kinds/)).toBeTruthy();
  });

  it('summarizes counts, partial pages and filters', () => {
    expect(searchSummary(50, true, '', '')).toBe('50+ symbols');
    expect(searchSummary(2, false, 'a', '')).toBe('2 symbols matching “a”');
    expect(searchSummary(1, false, '', 'class')).toBe('1 symbol (class)');
  });

  it('debounces typing into one search and links results to the code view', async () => {
    const searches = symbolsApi((params) => ({
      status: 200,
      body: { snapshot: SNAPSHOT, symbols: params.get('q') === 'route' ? [symbol('Router.route', 'src/router.ts', 42)] : [symbol('main')], nextCursor: null },
    }));
    renderAt();

    expect(await screen.findByText('main')).toBeTruthy();
    expect(searches).toHaveLength(1);
    expect(searches[0]!.get('q')).toBeNull();

    await userEvent.type(screen.getByRole('searchbox'), 'route');
    const result = await screen.findByRole('link', { name: /Router\.route/ });

    // One request for the initial list, one for the settled query; none per keystroke.
    expect(searches.map((params) => params.get('q'))).toEqual([null, 'route']);
    expect(screen.getByTestId('location').textContent).toBe('?q=route');
    expect(result.getAttribute('href')).toBe(`/repositories/${ID}/code?file=src%2Frouter.ts&line=42`);
  });

  it('filters by kind through the URL', async () => {
    const searches = symbolsApi(() => ({ status: 200, body: { snapshot: SNAPSHOT, symbols: [], nextCursor: null } }));
    renderAt('?q=x');

    expect(await screen.findByText('No matching symbols')).toBeTruthy();
    await userEvent.selectOptions(screen.getByRole('combobox'), 'class');

    await waitFor(() => expect(searches.at(-1)?.get('kind')).toBe('class'));
    expect(searches.at(-1)?.get('q')).toBe('x');
    expect(screen.getByTestId('location').textContent).toBe('?q=x&kind=class');
  });

  it('pages with Load more and restarts if the snapshot changed between pages', async () => {
    let reanalyzed = false;
    const searches = symbolsApi((params) => {
      const cursor = params.get('cursor');
      if (cursor === 'page-2' && !reanalyzed) {
        reanalyzed = true;
        return { status: 409, body: { error: { code: 'snapshot_changed', message: 'Snapshot changed.' } } };
      }
      if (cursor) return { status: 200, body: { snapshot: { ...SNAPSHOT, runId: 'run-2' }, symbols: [symbol('beta')], nextCursor: null } };
      return { status: 200, body: { snapshot: { ...SNAPSHOT, runId: reanalyzed ? 'run-2' : 'run-1' }, symbols: [symbol('alpha')], nextCursor: 'page-2' } };
    });
    renderAt();

    await screen.findByText('alpha');
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));

    // The stale cursor is rejected, so the search starts over on the new snapshot.
    await waitFor(() => expect(searches).toHaveLength(3));
    expect(searches[2]!.get('cursor')).toBeNull();
    await screen.findByText('alpha');

    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('beta')).toBeTruthy();
    expect(screen.getByText('alpha')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.queryByText('A newer analysis of this repository is available.')).toBeNull();
  });

  it('points to the overview when the repository has not been analyzed', async () => {
    symbolsApi(() => ({ status: 404, body: { error: { code: 'not_analyzed', message: 'Not analyzed.', details: { latestRunStatus: null } } } }));
    renderAt();

    expect(await screen.findByText('Not analyzed yet')).toBeTruthy();
  });
});
