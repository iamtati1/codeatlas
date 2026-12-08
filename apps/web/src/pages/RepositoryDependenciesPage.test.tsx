import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { DependencyOverview, FileDependencies, NeighborEdge } from '../api/types';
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

function overview(overrides: Partial<DependencyOverview> = {}): DependencyOverview {
  return {
    snapshot: SNAPSHOT,
    complete: true,
    limits: { nodes: 500, edges: 2000 },
    totals: { nodes: 3, edges: 3, filesWithoutEdges: 2, references: { resolved: 3, unresolved: 1, external: 4 }, cycles: 1 },
    nodes: [
      { path: 'src/a.ts', status: 'analyzed', language: 'typescript', incoming: 1, outgoing: 1, cycleId: 1 },
      { path: 'src/b.ts', status: 'analyzed', language: 'typescript', incoming: 1, outgoing: 2, cycleId: 1 },
      { path: 'src/c.ts', status: 'analyzed', language: 'typescript', incoming: 1, outgoing: 0, cycleId: null },
    ],
    edges: [
      { source: 'src/a.ts', target: 'src/b.ts', typeOnly: false, referenceCount: 1, referenceKinds: ['import'], cycleId: 1 },
      { source: 'src/b.ts', target: 'src/a.ts', typeOnly: false, referenceCount: 1, referenceKinds: ['import'], cycleId: 1 },
      { source: 'src/b.ts', target: 'src/c.ts', typeOnly: true, referenceCount: 1, referenceKinds: ['import'], cycleId: null },
    ],
    cyclesComputed: true,
    cycles: [{ id: 1, size: 2, typeOnlyDependent: false, complete: true, paths: ['src/a.ts', 'src/b.ts'] }],
    topFiles: [],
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
      if (url.pathname.endsWith('/dependencies')) return { status: 200, body: overview() };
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
    expect(await screen.findByText('Most connected files')).toBeTruthy();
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

describe('RepositoryDependenciesPage — repository', () => {
  it('shows totals, cycles, most-connected files and the layered graph', async () => {
    dependenciesApi((_request, url) => (url.pathname.endsWith('/dependencies') ? { status: 200, body: overview() } : undefined));
    renderAt();

    expect(await screen.findByText('Files with dependencies')).toBeTruthy();
    expect(screen.getByText('4 external · 1 unresolved')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Dependency graph of 3 files in 2 layers' })).toBeTruthy();

    const cycles = screen.getByRole('region', { name: /^Cycles/ });
    expect(within(cycles).getByText(/2 files, starting with/)).toBeTruthy();
    expect(within(cycles).getByRole('link', { name: 'src/b.ts' }).getAttribute('href')).toBe(`${BASE}/dependencies?file=src%2Fb.ts`);

    const connected = screen.getByRole('region', { name: 'Most connected files' });
    expect(within(connected).getAllByRole('link').map((link) => link.textContent)).toEqual(['src/b.ts', 'src/a.ts', 'src/c.ts']);
  });

  it('offers the most-connected files instead of a graph when the repository is too large', async () => {
    dependenciesApi((_request, url) =>
      url.pathname.endsWith('/dependencies')
        ? {
            status: 200,
            body: overview({
              complete: false,
              nodes: [],
              edges: [],
              totals: { nodes: 3000, edges: 9000, filesWithoutEdges: 10, references: { resolved: 9000, unresolved: 0, external: 0 }, cycles: null },
              cyclesComputed: false,
              cycles: [],
              topFiles: [{ path: 'src/hub.ts', incoming: 1200, outgoing: 3 }],
            }),
          }
        : undefined
    );
    renderAt();

    expect(await screen.findByText(/more than the 500 files and 2000 imports/)).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText(/Not computed: this repository has too many dependencies/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'src/hub.ts' }).getAttribute('href')).toBe(`${BASE}/dependencies?file=src%2Fhub.ts`);
  });

  it('says when there are no internal dependencies', async () => {
    dependenciesApi(() => ({
      status: 200,
      body: overview({ nodes: [], edges: [], cycles: [], totals: { nodes: 0, edges: 0, filesWithoutEdges: 4, references: { resolved: 0, unresolved: 0, external: 2 }, cycles: 0 } }),
    }));
    renderAt();
    expect(await screen.findByText('No internal dependencies')).toBeTruthy();
  });

  it('points to the overview when the repository has not been analyzed', async () => {
    dependenciesApi(() => ({ status: 404, body: { error: { code: 'not_analyzed', message: 'Not analyzed.', details: { latestRunStatus: null } } } }));
    renderAt();
    expect(await screen.findByText('Not analyzed yet')).toBeTruthy();
  });

  it('offers a refresh when a later response comes from a newer analysis', async () => {
    let calls = 0;
    dependenciesApi((_request, url) => {
      calls += 1;
      const runId = calls === 1 ? 'run-1' : 'run-2';
      if (url.pathname.endsWith('/dependencies')) return { status: 200, body: overview({ snapshot: { ...SNAPSHOT, runId } }) };
      return { status: 200, body: fileDependencies({ snapshot: { ...SNAPSHOT, runId } }) };
    });
    renderAt();

    await screen.findByText('Most connected files');
    await userEvent.click(within(screen.getByRole('region', { name: 'Most connected files' })).getByRole('link', { name: 'src/a.ts' }));
    expect(await screen.findByText('A newer analysis of this repository is available.')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await screen.findByRole('heading', { name: 'src/a.ts' });
    await waitFor(() => expect(screen.queryByText('A newer analysis of this repository is available.')).toBeNull());
  });
});

describe('RepositoryDependenciesPage — graph exploration', () => {
  /** A complete graph with more connected files than can be drawn at once. */
  function largeOverview(count = 183): DependencyOverview {
    const nodes = Array.from({ length: count }, (_, index) => ({
      path: `src/module-${String(index).padStart(3, '0')}.ts`,
      status: 'analyzed' as const,
      language: 'typescript',
      incoming: 1,
      outgoing: 1,
      cycleId: null,
    }));
    nodes.push({ path: 'src/core/hub.ts', status: 'analyzed', language: 'typescript', incoming: 90, outgoing: 4, cycleId: null });
    return overview({
      nodes,
      edges: [],
      cycles: [],
      totals: { nodes: nodes.length, edges: 466, filesWithoutEdges: 60, references: { resolved: 472, unresolved: 1, external: 303 }, cycles: 0 },
    });
  }

  it('puts the whole graph first when it is small enough, with the totals after it', async () => {
    dependenciesApi((_request, url) => (url.pathname.endsWith('/dependencies') ? { status: 200, body: overview() } : undefined));
    renderAt();

    const graph = await screen.findByRole('region', { name: 'Repository graph' });
    expect(within(graph).getByRole('img', { name: 'Dependency graph of 3 files in 2 layers' })).toBeTruthy();
    const summary = screen.getByRole('region', { name: 'Repository summary' });
    // The graph comes before the statistics in the page.
    expect(graph.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('explains a repository over the drawing limit and offers search and suggested files instead', async () => {
    dependenciesApi((_request, url) => (url.pathname.endsWith('/dependencies') ? { status: 200, body: largeOverview() } : undefined));
    renderAt();

    const start = await screen.findByRole('region', { name: 'Explore the graph one file at a time' });
    expect(within(start).getByText(/184 connected files, more than the 150 that can be drawn clearly at once/)).toBeTruthy();
    expect(within(start).getByText(/All 466 dependencies are loaded/)).toBeTruthy();
    // No whole-repository drawing, and the limit stays.
    expect(screen.queryByRole('img')).toBeNull();

    const suggestions = within(start).getByRole('list', { name: 'Suggested files' });
    const items = within(suggestions).getAllByRole('link');
    expect(items).toHaveLength(8);
    expect(items[0]!.getAttribute('href')).toBe(`${BASE}/dependencies?file=src%2Fcore%2Fhub.ts`);
    expect(within(items[0]!).getByText('hub.ts')).toBeTruthy();
    expect(within(items[0]!).getByText('src/core')).toBeTruthy();

    // The search box is ready and covers every connected file.
    expect(screen.getByRole('searchbox', { name: 'Find a file in the dependency graph' }).getAttribute('placeholder')).toMatch(/184 connected files/);
  });

  it('finds a file by name and opens its graph with Enter or a click', async () => {
    dependenciesApi((_request, url) => {
      if (url.pathname.endsWith('/dependencies/file')) {
        const path = url.searchParams.get('path')!;
        return { status: 200, body: fileDependencies({ file: { path, status: 'analyzed', language: 'typescript' } }) };
      }
      if (url.pathname.endsWith('/dependencies')) return { status: 200, body: largeOverview() };
      return undefined;
    });
    renderAt();

    const search = await screen.findByRole('searchbox', { name: 'Find a file in the dependency graph' });
    await waitFor(() => expect((search as HTMLInputElement).disabled).toBe(false));

    await userEvent.type(search, 'hub');
    const results = screen.getByRole('list', { name: 'Matching files' });
    expect(within(results).getAllByRole('link').map((link) => link.querySelector('.file-search-path')?.textContent)).toEqual(['src/core/hub.ts']);
    await userEvent.keyboard('{Enter}');
    expect(location()).toBe(`${BASE}/dependencies?file=src%2Fcore%2Fhub.ts`);
    expect(await screen.findByRole('heading', { name: 'src/core/hub.ts' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Dependency graph of src/core/hub.ts' })).toBeTruthy();
    expect((search as HTMLInputElement).value).toBe('');

    // Still available while a file is focused.
    await userEvent.type(search, 'module 007');
    await userEvent.click(within(screen.getByRole('list', { name: 'Matching files' })).getByRole('link'));
    expect(location()).toBe(`${BASE}/dependencies?file=src%2Fmodule-007.ts`);
    expect(await screen.findByRole('heading', { name: 'src/module-007.ts' })).toBeTruthy();

    await userEvent.type(search, 'no-such-file');
    expect(screen.getByText('No connected file matches “no-such-file”.')).toBeTruthy();
  });

  it('labels the sides of a file’s graph and keeps the type-only and cycle legend', async () => {
    dependenciesApi((_request, url) => (url.pathname.endsWith('/dependencies/file') ? { status: 200, body: fileDependencies() } : undefined));
    renderAt('?file=src/a.ts');

    const stage = await screen.findByRole('region', { name: 'Dependency graph of src/a.ts' });
    expect(within(stage).getByText('← Imported by 1')).toBeTruthy();
    expect(within(stage).getByText('Imports 3 →')).toBeTruthy();
    expect(within(stage).getByText('type-only')).toBeTruthy();
    expect(within(stage).getByText('cycle')).toBeTruthy();
    expect(within(stage).getByRole('img', { name: /src\/a\.ts: imported by 1 file/ })).toBeTruthy();
    // Type-only edges keep their own style in the drawing.
    expect(stage.querySelectorAll('path.graph-edge.type-only')).toHaveLength(1);
  });

  it('keeps a file’s graph working when the file search cannot load', async () => {
    dependenciesApi((_request, url) => (url.pathname.endsWith('/dependencies/file') ? { status: 200, body: fileDependencies() } : undefined));
    renderAt('?file=src/a.ts');

    expect(await screen.findByRole('heading', { name: 'src/a.ts' })).toBeTruthy();
    const search = screen.getByRole('searchbox', { name: 'Find a file in the dependency graph' }) as HTMLInputElement;
    await waitFor(() => expect(search.placeholder).toBe('File search is unavailable'));
    expect(search.disabled).toBe(true);
  });
});

describe('RepositoryDependenciesPage — files with many neighbors', () => {
  it('draws up to 25 files per side and lists the rest, instead of crashing (regression)', async () => {
    const importers = Array.from({ length: 30 }, (_, index) => neighbor(`src/importer-${String(index).padStart(2, '0')}.ts`));
    const imports = Array.from({ length: 27 }, (_, index) => neighbor(`src/import-${String(index).padStart(2, '0')}.ts`, { typeOnly: index === 0 }));
    dependenciesApi((_request, url) =>
      url.pathname.endsWith('/dependencies/file')
        ? {
            status: 200,
            body: fileDependencies({
              file: { path: 'src/hub.ts', status: 'analyzed', language: 'typescript' },
              incoming: { total: 30, complete: true, edges: importers },
              outgoing: { total: 27, complete: true, edges: imports },
              cycle: { computed: true, inCycle: false, size: 0, typeOnlyDependent: false, paths: [], complete: true },
            }),
          }
        : undefined
    );
    renderAt('?file=src/hub.ts');

    const stage = await screen.findByRole('region', { name: 'Dependency graph of src/hub.ts' });
    const graph = within(stage).getByRole('img', { name: /src\/hub\.ts: imported by 30 files, imports 27 files/ });
    // 25 importers + 25 imports + the file itself, with one edge per drawn neighbor.
    expect(graph.querySelectorAll('g.graph-node')).toHaveLength(51);
    expect(graph.querySelectorAll('path.graph-edge')).toHaveLength(50);
    expect(graph.querySelectorAll('path.graph-edge.type-only')).toHaveLength(1);
    expect([...graph.querySelectorAll('text.graph-more')].map((text) => text.textContent)).toEqual([
      '+5 more in the list below',
      '+2 more in the list below',
    ]);
    // The legend counts every neighbor, and the lists hold all of them.
    expect(within(stage).getByText('← Imported by 30')).toBeTruthy();
    expect(within(stage).getByText('Imports 27 →')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: /^Imported by/ })).getByRole('link', { name: 'src/importer-29.ts' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: /^Imports \d/ })).getByRole('link', { name: 'src/import-26.ts' })).toBeTruthy();
  });
});
