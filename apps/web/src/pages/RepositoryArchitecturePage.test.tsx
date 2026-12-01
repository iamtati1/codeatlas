import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ArchitectureOverview } from '../api/types';
import { makeRepository, mockFetch } from '../test/fetch';
import { RepositoryArchitecturePage } from './RepositoryArchitecturePage';

const ID = '11111111-1111-4111-8111-111111111111';
const BASE = `/repositories/${ID}`;
const SNAPSHOT = { runId: 'run-1', commitSha: 'abcdef1234', completedAt: '2026-11-30T12:00:00.000Z', analyzerVersion: 'v1', treeTruncated: false };

function overview(overrides: Partial<ArchitectureOverview> = {}): ArchitectureOverview {
  return {
    snapshot: SNAPSHOT,
    complete: true,
    latestRun: { status: 'succeeded', createdAt: '2026-11-30T12:00:00.000Z', completedAt: '2026-11-30T12:01:00.000Z', errorSummary: null, isSnapshot: true },
    files: {
      inTree: 16,
      stored: 16,
      leftoverFromEarlierTree: 0,
      byStatus: { analyzed: 6, skipped: 5, timed_out: 1, failed: 1, binary: 1, empty: 1, oversized: 1, unanalyzed: 0, not_in_snapshot: 0 },
      skippedByReason: { unsupported_language: 2, generated_path: 1, empty: 1, minified: 1 },
    },
    languages: {
      totalFiles: 16,
      analyzedFiles: 6,
      entries: [
        { language: 'typescript', files: 9, analyzedFiles: 4, symbols: 12 },
        { language: 'javascript', files: 3, analyzedFiles: 1, symbols: 1 },
        { language: 'tsx', files: 1, analyzedFiles: 1, symbols: 1 },
        { language: null, files: 3, analyzedFiles: 0, symbols: 0 },
      ],
    },
    symbols: {
      total: 14,
      byKind: { function: 4, class: 1, interface: 0, type: 1, variable: 7, method: 1, enum: 0, module: 0, unknown: 0 },
      topFiles: { total: 12, complete: false, files: [{ path: 'src/many.ts', language: 'typescript', symbols: 4 }] },
    },
    dependencies: {
      edges: { total: 4, typeOnly: 1 },
      references: { resolved: 4, unresolved: 1, external: 3, typeOnly: 1, selfReferences: 0, externalSpecifiers: 2 },
      topIncoming: { total: 2, complete: true, files: [{ path: 'src/util.ts', count: 3 }, { path: 'src/index.ts', count: 1 }] },
      topOutgoing: { total: 14, complete: false, files: [{ path: 'src/index.ts', count: 1 }] },
      cycles: { computed: true, edgeBudget: 50000, count: 1, largest: 2, typeOnlyDependent: 0, filesInCycles: 2 },
    },
    health: {
      treeTruncated: false,
      leftoverFromEarlierTree: 0,
      failed: 1,
      timedOut: 1,
      unanalyzed: 0,
      notInSnapshot: 0,
      syntaxErrors: 1,
      symbolLimitHit: 0,
      unresolvedReferences: 1,
      failedFiles: {
        total: 2,
        complete: true,
        files: [
          { path: 'src/crash.ts', status: 'failed', error: 'parser crashed <img src=x onerror="window.__pwned=1">' },
          { path: 'src/slow.ts', status: 'timed_out', error: null },
        ],
      },
    },
    limits: { topFiles: 10, failedFiles: 20 },
    ...overrides,
  };
}

function architectureApi(respond: (call: number) => { status: number; body: unknown }) {
  let calls = 0;
  mockFetch(({ path }) => {
    if (path === `/api/v1/repositories/${ID}`) return { status: 200, body: makeRepository({ id: ID }) };
    if (path === `/api/v1/repositories/${ID}/architecture`) return respond(++calls);
    return { status: 500, body: { error: { code: 'unexpected', message: path } } };
  });
}

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={[`${BASE}/architecture`]}>
      <Routes>
        <Route path="/repositories/:repositoryId/architecture" element={<RepositoryArchitecturePage />} />
      </Routes>
    </MemoryRouter>
  );

const row = (table: HTMLElement, label: string | RegExp) => within(table).getByRole('rowheader', { name: label }).closest('tr')!;
const cells = (tableRow: HTMLElement) => [...tableRow.querySelectorAll('td')].map((cell) => cell.textContent);

describe('RepositoryArchitecturePage', () => {
  it('shows every section from one snapshot, with the Architecture tab active', async () => {
    architectureApi(() => ({ status: 200, body: overview() }));
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Repository summary' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Architecture' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByText(/Analysis of commit/).textContent).toContain('abcdef1');
    for (const heading of ['Languages', /^Symbols/, 'Dependencies', 'Analysis health']) {
      expect(screen.getByRole('heading', { name: heading })).toBeTruthy();
    }

    const outcomes = screen.getByRole('table', { name: /Files by analysis outcome/ });
    expect(cells(row(outcomes, 'Analyzed'))).toEqual(['6', '38%']);
    expect(cells(row(outcomes, /^Kept from an earlier tree/))).toEqual(['0', '0%']);
    expect(screen.getByText(/2 language not supported · 1 generated or vendored path · 1 whitespace only · 1 minified/)).toBeTruthy();
  });

  it('keeps "Not recognized" separate and explains it reflects analyzer coverage', async () => {
    architectureApi(() => ({ status: 200, body: overview() }));
    renderPage();

    const table = await screen.findByRole('table', { name: /Files by language/ });
    expect(cells(row(table, 'TypeScript'))).toEqual(['9', '56%', '4', '67%', '12']);
    expect(cells(row(table, 'Not recognized'))).toEqual(['3', '19%', '0', '0%', '0']);
    const languages = within(table).getAllByRole('rowheader').map((header) => header.textContent);
    expect(languages).toEqual(['TypeScript', 'JavaScript', 'TypeScript (TSX)', 'Not recognized']);
    expect(screen.getByText(/reflect analyzer coverage, not what the repository is made of/)).toBeTruthy();
  });

  it('shows symbol kinds, capped rankings and links into the explorer', async () => {
    architectureApi(() => ({ status: 200, body: overview() }));
    renderPage();

    const kinds = await screen.findByRole('table', { name: /Declarations by kind/ });
    expect(cells(row(kinds, 'Variables'))).toEqual(['7', '50%']);
    expect(cells(row(kinds, 'Enums'))).toEqual(['0', '0%']);
    expect(screen.getByRole('link', { name: 'src/many.ts' }).getAttribute('href')).toBe(`${BASE}/code?file=src%2Fmany.ts`);
    expect(screen.getByText('Showing 1 of 12 files with symbols.')).toBeTruthy();

    expect(screen.getByRole('link', { name: 'src/util.ts' }).getAttribute('href')).toBe(`${BASE}/dependencies?file=src%2Futil.ts`);
    expect(screen.getByText('Showing 1 of 14 files.')).toBeTruthy();
    expect(screen.getByText('largest 2 files · 0 type-only')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the dependency graph' }).getAttribute('href')).toBe(`${BASE}/dependencies`);
  });

  it('lists health problems and renders failure messages as text', async () => {
    architectureApi(() => ({ status: 200, body: overview() }));
    renderPage();

    await screen.findByRole('heading', { name: 'Analysis health' });
    expect(screen.getByText('Complete snapshot')).toBeTruthy();
    expect(screen.getByText('Analysis failed: 1')).toBeTruthy();
    expect(screen.getByText('Parsed with syntax errors: 1')).toBeTruthy();
    expect(screen.getByText('Unresolved imports: 1')).toBeTruthy();
    expect(screen.queryByText(/Symbol limit reached/)).toBeNull();
    expect(screen.getByText(/parser crashed <img src=x/)).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('never shows unavailable values as zero', async () => {
    architectureApi(() => ({
      status: 200,
      body: overview({
        snapshot: { ...SNAPSHOT, treeTruncated: true },
        complete: false,
        files: { ...overview().files, inTree: null, leftoverFromEarlierTree: null },
        dependencies: {
          ...overview().dependencies,
          cycles: { computed: false, edgeBudget: 50000, count: null, largest: null, typeOnlyDependent: null, filesInCycles: null },
        },
        health: { ...overview().health, treeTruncated: true, leftoverFromEarlierTree: null },
      }),
    }));
    renderPage();

    expect(await screen.findByText('Not computed')).toBeTruthy();
    expect(screen.getByText('over 50,000 edges')).toBeTruthy();
    expect(screen.getByText('Incomplete snapshot')).toBeTruthy();
    expect(screen.getByText(/unknown files are kept from an earlier tree/)).toBeTruthy();
    expect(screen.getByText(/GitHub returned an incomplete file list/)).toBeTruthy();
    const filesCard = screen.getByText('Files in tree').closest('.stat-card')!;
    expect(within(filesCard as HTMLElement).getByText('unknown')).toBeTruthy();
  });

  it('says when nothing is wrong, and when a newer analysis is running or failed', async () => {
    const clean = overview();
    clean.health = { ...clean.health, failed: 0, timedOut: 0, syntaxErrors: 0, unresolvedReferences: 0, failedFiles: { total: 0, complete: true, files: [] } };
    clean.latestRun = { status: 'failed', createdAt: '2026-11-30T13:00:00.000Z', completedAt: '2026-11-30T13:01:00.000Z', errorSummary: 'GitHub rate limit', isSnapshot: false };
    architectureApi(() => ({ status: 200, body: clean }));
    renderPage();

    expect(await screen.findByText(/No failures, time-outs, syntax errors, symbol-limit hits or unresolved imports/)).toBeTruthy();
    expect(screen.getByText(/The most recent analysis failed: GitHub rate limit\. This page shows the last successful analysis\./)).toBeTruthy();
  });

  it('says a newer analysis is in progress without showing its progress', async () => {
    architectureApi(() => ({
      status: 200,
      body: overview({ latestRun: { status: 'running', createdAt: '2026-11-30T13:00:00.000Z', completedAt: null, errorSummary: null, isSnapshot: false } }),
    }));
    renderPage();
    expect(await screen.findByText(/A newer analysis is in progress\. This page shows the last successful analysis\./)).toBeTruthy();
  });

  it('shows empty, not-analyzed and error states, and retries', async () => {
    architectureApi((call) =>
      call === 1
        ? { status: 503, body: { error: { code: 'graph_timeout', message: 'The dependency graph took too long to load.' } } }
        : { status: 200, body: overview({ files: { ...overview().files, inTree: 0, stored: 0 } }) }
    );
    renderPage();

    expect(await screen.findByText('The dependency graph took too long to load.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('This snapshot has no files')).toBeTruthy();
  });

  it('points to the overview when the repository has not been analyzed', async () => {
    architectureApi(() => ({ status: 404, body: { error: { code: 'not_analyzed', message: 'Not analyzed.', details: { latestRunStatus: 'running' } } } }));
    renderPage();
    expect(await screen.findByText('Not analyzed yet')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to the overview' }).getAttribute('href')).toBe(BASE);
  });
});
