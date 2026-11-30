import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { makeRepository, mockFetch, type MockRequest, type MockResponse } from '../test/fetch';
import { RepositoryCodePage } from './RepositoryCodePage';

const ID = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT = { runId: 'run-1', commitSha: 'abcdef1234', completedAt: '2026-11-30T12:00:00.000Z', analyzerVersion: 'v1' };

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

const renderAt = (search = '') =>
  render(
    <MemoryRouter initialEntries={[`/repositories/${ID}/code${search}`]}>
      <Routes>
        <Route path="/repositories/:repositoryId/code" element={<><RepositoryCodePage /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>
  );

const location = () => screen.getByTestId('location').textContent;

function fileDetail(path: string, overrides: Record<string, unknown> = {}) {
  return {
    snapshot: SNAPSHOT,
    file: { path, language: 'typescript', sizeBytes: 120, status: 'analyzed', contentAvailable: true },
    analysis: { status: 'analyzed', language: 'typescript', skipReason: null, errorMessage: null, symbolCount: 1, moduleReferenceCount: 1, diagnostics: {} },
    symbols: [
      { name: 'main', qualifiedName: 'main', kind: 'function', startLine: 3, endLine: 5, startColumn: 0, endColumn: 1, signature: 'function main()', exportType: 'named', modifiers: [] },
    ],
    moduleReferences: [
      { ordinal: 0, kind: 'import', specifier: './lib/a', bindings: [], isTypeOnly: false, startLine: 1, endLine: 1, resolution: 'resolved', resolvedPath: 'src/lib/a.ts' },
      { ordinal: 1, kind: 'import', specifier: 'react', bindings: [], isTypeOnly: false, startLine: 2, endLine: 2, resolution: 'external', resolvedPath: null },
    ],
    dependencies: { incoming: 2, outgoing: 1, unresolved: 0, external: 1 },
    ...overrides,
  };
}

/** A small fake repository behind the explorer API. */
function explorerApi(overrides: (request: MockRequest) => MockResponse | undefined = () => undefined) {
  return mockFetch((request) => {
    const override = overrides(request);
    if (override) return override;

    const url = new URL(`http://x${request.path}`);
    const path = url.searchParams.get('path') ?? '';
    if (url.pathname === `/api/v1/repositories/${ID}`) {
      return { status: 200, body: makeRepository({ id: ID }) };
    }
    if (url.pathname.endsWith('/tree')) {
      if (path === '') {
        return {
          status: 200,
          body: {
            snapshot: SNAPSHOT,
            path: '',
            entries: [
              { type: 'directory', name: 'src', path: 'src', fileCount: 3 },
              { type: 'file', name: 'logo.bin', path: 'logo.bin', language: null, sizeBytes: 10, status: 'binary' },
            ],
            nextCursor: null,
          },
        };
      }
      if (path === 'src') {
        const cursor = url.searchParams.get('cursor');
        return {
          status: 200,
          body: cursor
            ? { snapshot: SNAPSHOT, path: 'src', entries: [{ type: 'file', name: 'z.ts', path: 'src/z.ts', language: 'typescript', sizeBytes: 5, status: 'analyzed' }], nextCursor: null }
            : { snapshot: SNAPSHOT, path: 'src', entries: [{ type: 'file', name: 'index.ts', path: 'src/index.ts', language: 'typescript', sizeBytes: 120, status: 'analyzed' }], nextCursor: 'next-page' },
        };
      }
      return { status: 404, body: { error: { code: 'path_not_found', message: 'Path not found.' } } };
    }
    if (url.pathname.endsWith('/files/content')) {
      return { status: 200, body: { snapshot: SNAPSHOT, path, content: 'line one\nline two\nline three\nline four\nline five', sizeBytes: 47, lineCount: 5 } };
    }
    if (url.pathname.endsWith('/files')) {
      return { status: 200, body: fileDetail(path) };
    }
    return { status: 500, body: { error: { code: 'unexpected', message: `Unexpected ${request.path}` } } };
  });
}

describe('RepositoryCodePage', () => {
  it('browses one folder level at a time, keeping the URL in step', async () => {
    explorerApi();
    renderAt();

    const root = await screen.findByRole('list', { name: 'Repository root' });
    expect(within(root).getByText('binary')).toBeTruthy();
    expect(screen.getByText('Select a file to see its source, symbols and imports.')).toBeTruthy();

    await userEvent.click(within(root).getByRole('link', { name: /src/ }));
    expect(location()).toBe(`/repositories/${ID}/code?path=src`);

    const folder = await screen.findByRole('list', { name: 'Contents of src' });
    const crumbs = screen.getByRole('navigation', { name: 'Folder' });
    expect(within(crumbs).getByText('src').getAttribute('aria-current')).toBe('page');

    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await within(folder).findByText('z.ts')).toBeTruthy();
    expect(within(folder).getByText('index.ts')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

    await userEvent.click(within(folder).getByRole('link', { name: /index\.ts/ }));
    expect(location()).toBe(`/repositories/${ID}/code?path=src&file=src%2Findex.ts`);
    expect(await screen.findByRole('heading', { name: 'src/index.ts' })).toBeTruthy();
    expect(screen.getByText('2 files')).toBeTruthy();

    await userEvent.click(within(crumbs).getByRole('link', { name: 'hello-world' }));
    expect(location()).toBe(`/repositories/${ID}/code`);
  });

  it('shows symbols and imports, linking resolved imports and lines back into the explorer', async () => {
    explorerApi();
    renderAt('?file=src/index.ts');

    await screen.findByRole('heading', { name: 'src/index.ts' });
    await userEvent.click(screen.getByRole('tab', { name: 'Symbols (1)' }));
    const symbol = screen.getByRole('link', { name: /main/ });
    expect(symbol.getAttribute('href')).toBe(`/repositories/${ID}/code?path=src&file=src%2Findex.ts&line=3`);

    await userEvent.click(screen.getByRole('tab', { name: 'Imports (2)' }));
    expect(screen.getByRole('link', { name: 'src/lib/a.ts' }).getAttribute('href')).toBe(`/repositories/${ID}/code?path=src%2Flib&file=src%2Flib%2Fa.ts`);
    expect(screen.getByText('external')).toBeTruthy();

    await userEvent.click(screen.getByRole('tab', { name: 'Symbols (1)' }));
    await userEvent.click(screen.getByRole('link', { name: /main/ }));
    expect(location()).toContain('line=3');
    expect(screen.getByRole('tab', { name: 'Source' }).getAttribute('aria-selected')).toBe('true');
  });

  it('renders source as literal text and highlights the requested line', async () => {
    const hostile = '<script>window.__pwned = true</script>\n<img src=x onerror="window.__pwned = true">\nconst ok = 1;';
    explorerApi(({ path }) =>
      path.includes('/files/content') ? { status: 200, body: { snapshot: SNAPSHOT, path: 'evil.html', content: hostile, sizeBytes: hostile.length, lineCount: 3 } } : undefined
    );
    renderAt('?file=evil.html&line=3');

    const source = await screen.findByLabelText('Source of evil.html');
    expect(source.querySelector('script')).toBeNull();
    expect(source.querySelector('img')).toBeNull();
    expect(source.textContent).toContain('<script>window.__pwned = true</script>');
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();

    const highlighted = source.querySelectorAll('.source-line.highlighted');
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]!.textContent).toBe('3const ok = 1;\n');
  });

  it('explains files whose content is unavailable', async () => {
    explorerApi(({ path }) =>
      path.includes('/files/content')
        ? { status: 409, body: { error: { code: 'content_unavailable', message: 'No content.', details: { reason: 'binary' } } } }
        : undefined
    );
    renderAt('?file=logo.bin');

    expect(await screen.findByText('Binary files are not displayed.')).toBeTruthy();
  });

  it('shows loading, then an error state when the file request fails', async () => {
    explorerApi(({ path }) =>
      path.includes('/files?') ? { status: 404, body: { error: { code: 'file_not_found', message: 'File not found.' } } } : undefined
    );
    renderAt('?file=gone.ts');

    expect(screen.getByText('Loading repository…')).toBeTruthy();
    expect(await screen.findByText('File not found')).toBeTruthy();
  });

  it('points to the overview when the repository has not been analyzed', async () => {
    explorerApi(({ path }) =>
      path.includes('/tree')
        ? { status: 404, body: { error: { code: 'not_analyzed', message: 'Not analyzed.', details: { latestRunStatus: 'failed' } } } }
        : undefined
    );
    renderAt();

    expect(await screen.findByText('Not analyzed yet')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to the overview' }).getAttribute('href')).toBe(`/repositories/${ID}`);
  });

  it('offers a refresh when a later response comes from a newer analysis', async () => {
    let run = 'run-1';
    explorerApi(({ path }) => {
      if (path.includes('/tree')) {
        // The folder loads first, from the original run; the file then comes from a newer one.
        return { status: 200, body: { snapshot: { ...SNAPSHOT, runId: run }, path: 'src', entries: [], nextCursor: null } };
      }
      if (path.includes('/files?')) {
        run = 'run-2';
        return { status: 200, body: { ...fileDetail('src/index.ts'), snapshot: { ...SNAPSHOT, runId: 'run-2' } } };
      }
      if (path.includes('/files/content')) {
        return { status: 200, body: { snapshot: { ...SNAPSHOT, runId: run }, path: 'src/index.ts', content: 'x', sizeBytes: 1, lineCount: 1 } };
      }
      return undefined;
    });
    renderAt('?file=src/index.ts');

    const notice = await screen.findByText('A newer analysis of this repository is available.');
    expect(notice).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await screen.findByRole('heading', { name: 'src/index.ts' });
    await waitFor(() => expect(screen.queryByText('A newer analysis of this repository is available.')).toBeNull());
  });
});
