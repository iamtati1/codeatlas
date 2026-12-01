import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { FileDependencies, NeighborEdge } from '../api/types';
import { makeRepository, mockFetch, type MockRequest, type MockResponse } from '../test/fetch';
import { RepositoryDependenciesPage } from './RepositoryDependenciesPage';

const ID = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT = { runId: 'run-1', commitSha: 'abcdef1234', completedAt: null, analyzerVersion: 'v1', treeTruncated: false };
const BASE = `/repositories/${ID}`;

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

const renderAt = (search = '') =>
  render(
    <MemoryRouter initialEntries={[`${BASE}/dependencies${search}`]}>
      <Routes>
        <Route path="/repositories/:repositoryId/dependencies" element={<><RepositoryDependenciesPage /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>
  );

const location = () => screen.getByTestId('location').textContent;

const neighbor = (path: string, overrides: Partial<NeighborEdge> = {}): NeighborEdge => ({
  path,
  status: 'analyzed',
  language: 'typescript',
  referenceCount: 1,
  referenceKinds: ['import'],
  specifiers: [`./${path}`],
  lines: [1],
  typeOnly: false,
  mutual: false,
  inCycle: false,
  ...overrides,
});

function fileDependencies(overrides: Partial<FileDependencies> = {}): FileDependencies {
  return {
    snapshot: SNAPSHOT,
    file: { path: 'src/a.ts', status: 'analyzed', language: 'typescript' },
    outgoing: {
      total: 3,
      complete: true,
      edges: [
        neighbor('src/b.ts', { mutual: true, inCycle: true, lines: [1, 9], referenceCount: 2 }),
        neighbor('src/types.ts', { typeOnly: true, lines: [2] }),
        neighbor('src/legacy.ts', { status: 'not_in_snapshot', lines: [8] }),
      ],
    },
    incoming: { total: 1, complete: true, edges: [neighbor('src/b.ts', { mutual: true, inCycle: true, lines: [3] })] },
    selfReferences: [{ specifier: './a', kind: 'import', lines: [6] }],
    unresolved: { total: 1, complete: true, references: [{ specifier: './missing', kind: 'import', typeOnly: false, lines: [5] }] },
    external: { total: 1, complete: true, specifiers: [{ specifier: 'react', kinds: ['import'], count: 2, lines: [3, 4] }] },
    cycle: { computed: true, inCycle: true, size: 2, typeOnlyDependent: false, paths: ['src/a.ts', 'src/b.ts'], complete: true },
    limits: { neighbors: 200, unresolved: 500, external: 200 },
    ...overrides,
  };
}

/** The repository plus the dependency endpoints, with per-test overrides. */
function dependenciesApi(handler: (request: MockRequest, url: URL) => MockResponse | undefined) {
  const requests: string[] = [];
  mockFetch((request) => {
    const url = new URL(`http://x${request.path}`);
    if (url.pathname === `/api/v1/repositories/${ID}`) return { status: 200, body: makeRepository({ id: ID }) };
    requests.push(request.path);
    return handler(request, url) ?? { status: 500, body: { error: { code: 'unexpected', message: request.path } } };
  });
  return requests;
}

describe('RepositoryDependenciesPage — one file', () => {
  it('lists importers, imports, references and the cycle, with links into the explorer', async () => {
    dependenciesApi((_request, url) => (url.pathname.endsWith('/dependencies/file') ? { status: 200, body: fileDependencies() } : undefined));
    renderAt('?file=src/a.ts');

    expect(await screen.findByRole('heading', { name: 'src/a.ts' })).toBeTruthy();
    expect(screen.getByRole('img', { name: /src\/a\.ts: imported by 1 file, imports 3 files, in a cycle of 2 files/ })).toBeTruthy();

    const imports = screen.getByRole('region', { name: /^Imports \d/ });
    const b = within(imports).getByRole('link', { name: 'src/b.ts' });
    expect(b.getAttribute('href')).toBe(`${BASE}/dependencies?file=src%2Fb.ts`);
    expect(within(imports).getByRole('link', { name: 'View source of src/b.ts' }).getAttribute('href')).toBe(`${BASE}/code?file=src%2Fb.ts`);
    // Lines of an import are in the focused file.
    expect(within(imports).getByRole('link', { name: '9' }).getAttribute('href')).toBe(`${BASE}/code?file=src%2Fa.ts&line=9`);
    expect(within(imports).getByText('type only')).toBeTruthy();
    expect(within(imports).getByText('not in snapshot')).toBeTruthy();
    expect(within(imports).getAllByText('mutual')).toHaveLength(1);

    // Lines of an importer are in the importing file.
    const importers = screen.getByRole('region', { name: /^Imported by/ });
    expect(within(importers).getByRole('link', { name: '3' }).getAttribute('href')).toBe(`${BASE}/code?file=src%2Fb.ts&line=3`);

    const cycle = screen.getByRole('region', { name: /In a cycle of 2 files/ });
    expect(within(cycle).getByText('src/a.ts').getAttribute('aria-current')).toBe('true');
    expect(within(cycle).getByRole('link', { name: 'src/b.ts' })).toBeTruthy();

    expect(within(screen.getByRole('region', { name: /External packages/ })).getByText('react')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: /Unresolved imports/ })).getByText('./missing')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: /Imports itself/ })).getByText('./a')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View source' }).getAttribute('href')).toBe(`${BASE}/code?file=src%2Fa.ts`);
  });

  it('focuses another file from the list or the graph, and back to the overview', async () => {
    const requests = dependenciesApi((_request, url) => {
      if (url.pathname.endsWith('/dependencies/file')) {
        const path = url.searchParams.get('path')!;
        return { status: 200, body: fileDependencies({ file: { path, status: 'analyzed', language: 'typescript' } }) };
      }
      return undefined;
    });
    renderAt('?file=src/a.ts');

    await screen.findByRole('heading', { name: 'src/a.ts' });
    await userEvent.click(within(screen.getByRole('region', { name: /^Imports \d/ })).getByRole('link', { name: 'src/types.ts' }));
    expect(location()).toBe(`${BASE}/dependencies?file=src%2Ftypes.ts`);
    expect(await screen.findByRole('heading', { name: 'src/types.ts' })).toBeTruthy();

    // Clicking a node in the drawing focuses it too.
    const graph = screen.getByRole('img', { name: /src\/types\.ts:/ });
    const legacyNode = [...graph.querySelectorAll('g.graph-node')].find((node) => node.querySelector('title')?.textContent === 'src/legacy.ts')!;
    fireEvent.click(legacyNode);
    expect(location()).toBe(`${BASE}/dependencies?file=src%2Flegacy.ts`);
    await screen.findByRole('heading', { name: 'src/legacy.ts' });

    await userEvent.click(screen.getByRole('link', { name: /All dependencies/ }));
    expect(location()).toBe(`${BASE}/dependencies`);
    expect(requests.filter((path) => path.includes('/dependencies/file'))).toHaveLength(3);
  });

  it('hides type-only imports through the URL and keeps the filter while navigating', async () => {
    dependenciesApi((_request, url) => (url.pathname.endsWith('/dependencies/file') ? { status: 200, body: fileDependencies() } : undefined));
    renderAt('?file=src/a.ts');

    await screen.findByRole('heading', { name: 'src/a.ts' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Hide type-only imports' }));
    expect(location()).toBe(`${BASE}/dependencies?file=src%2Fa.ts&types=hide`);
    expect(screen.getByText('1 type-only import is hidden.')).toBeTruthy();

    const imports = screen.getByRole('region', { name: /^Imports \d/ });
    expect(within(imports).queryByRole('link', { name: 'src/types.ts' })).toBeNull();
    expect(within(imports).getByRole('link', { name: 'src/b.ts' }).getAttribute('href')).toBe(`${BASE}/dependencies?file=src%2Fb.ts&types=hide`);
  });

  it('renders untrusted file names as text only', async () => {
    const hostile = 'src/<img src=x onerror="window.__pwned=1">.ts';
    dependenciesApi((_request, url) =>
      url.pathname.endsWith('/dependencies/file')
        ? { status: 200, body: fileDependencies({ outgoing: { total: 1, complete: true, edges: [neighbor(hostile)] } }) }
        : undefined
    );
    renderAt('?file=src/a.ts');

    await screen.findByRole('heading', { name: 'src/a.ts' });
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByRole('link', { name: hostile })).toBeTruthy();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('says when lists are capped, cycles were not computed, or the tree was truncated', async () => {
    dependenciesApi((_request, url) =>
      url.pathname.endsWith('/dependencies/file')
        ? {
            status: 200,
            body: fileDependencies({
              snapshot: { ...SNAPSHOT, treeTruncated: true },
              incoming: { total: 1240, complete: false, edges: [neighbor('src/z.ts')] },
              cycle: { computed: false, inCycle: false, size: 0, typeOnlyDependent: false, paths: [], complete: true },
            }),
          }
        : undefined
    );
    renderAt('?file=src/a.ts');

    expect(await screen.findByText('Showing the first 1 of 1240, in path order.')).toBeTruthy();
    expect(screen.getByText(/Cycles were not computed/)).toBeTruthy();
    expect(screen.getByText(/GitHub returned an incomplete file list/)).toBeTruthy();
  });

  it('explains a file that is gone from the latest snapshot', async () => {
    dependenciesApi(() => ({ status: 404, body: { error: { code: 'file_not_found', message: 'File not found.' } } }));
    renderAt('?file=src/gone.ts');
    expect(await screen.findByText('File not found')).toBeTruthy();
  });
});
