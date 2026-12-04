import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { api } from '../api/client';
import type { SymbolSearchResult } from '../api/types';
import { ExplorerError, isSnapshotChanged } from '../components/explorer/ExplorerError';
import { ExplorerLayout } from '../components/explorer/ExplorerLayout';
import { SnapshotNotice, useSnapshotTracker } from '../components/explorer/SnapshotNotice';
import { EmptyState, LoadingState } from '../components/states';

export const SYMBOL_KINDS = ['function', 'class', 'interface', 'type', 'variable', 'method', 'enum', 'module', 'unknown'] as const;

const PAGE_SIZE = 50;

/** "50+ symbols matching “auth” (class)": what the list shows, for sighted and screen-reader users. */
export function searchSummary(count: number, more: boolean, q: string, kind: string): string {
  const noun = count === 1 && !more ? 'symbol' : 'symbols';
  return `${count}${more ? '+' : ''} ${noun}${q ? ` matching “${q}”` : ''}${kind ? ` (${kind})` : ''}`;
}

type Load =
  | { state: 'loading' }
  | { state: 'error'; error: unknown }
  | { state: 'ready'; symbols: SymbolSearchResult[]; nextCursor: string | null; loadingMore: boolean };

/** `/repositories/:id/symbols?q=<text>&kind=<kind>`: search every symbol in the latest snapshot. */
export function RepositorySymbolsPage({ debounceMs = 250 }: { debounceMs?: number }) {
  const { repositoryId = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const q = searchParams.get('q') ?? '';
  const kind = searchParams.get('kind') ?? '';

  const [draft, setDraft] = useState(q);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const tracker = useSnapshotTracker();

  // Keep the input in step with back/forward navigation.
  useEffect(() => setDraft(q), [q]);

  // Debounce typing into the URL; the URL drives the search.
  useEffect(() => {
    if (draft === q) return;
    const timer = setTimeout(() => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (draft.trim()) next.set('q', draft);
          else next.delete('q');
          return next;
        },
        { replace: true }
      );
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [draft, q, debounceMs, setSearchParams]);

  useEffect(() => {
    let cancelled = false;
    setLoad({ state: 'loading' });
    api
      .searchSymbols(repositoryId, { q: q.trim(), kind, limit: PAGE_SIZE })
      .then((page) => {
        if (cancelled) return;
        tracker.observe(page.snapshot);
        setLoad({ state: 'ready', symbols: page.symbols, nextCursor: page.nextCursor, loadingMore: false });
      })
      .catch((error: unknown) => !cancelled && setLoad({ state: 'error', error }));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, q, kind, attempt, tracker.observe]);

  async function loadMore() {
    if (load.state !== 'ready' || !load.nextCursor) return;
    setLoad({ ...load, loadingMore: true });
    try {
      const page = await api.searchSymbols(repositoryId, { q: q.trim(), kind, limit: PAGE_SIZE, cursor: load.nextCursor });
      tracker.observe(page.snapshot);
      setLoad({ state: 'ready', symbols: [...load.symbols, ...page.symbols], nextCursor: page.nextCursor, loadingMore: false });
    } catch (error) {
      if (isSnapshotChanged(error)) {
        // Re-analyzed between pages: restart the search on the new snapshot.
        tracker.reset();
        setAttempt((value) => value + 1);
      } else {
        setLoad({ state: 'error', error });
      }
    }
  }

  function setKind(value: string) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (value) next.set('kind', value);
      else next.delete('kind');
      return next;
    });
  }

  const codeLink = (symbol: SymbolSearchResult) => {
    const params = new URLSearchParams({ file: symbol.path, line: String(symbol.startLine) });
    return `/repositories/${repositoryId}/code?${params.toString()}`;
  };

  return (
    <ExplorerLayout repositoryId={repositoryId}>
      {() => (
        <>
          {tracker.changed ? (
            <SnapshotNotice
              onRefresh={() => {
                tracker.reset();
                setAttempt((value) => value + 1);
              }}
            />
          ) : null}
          <form className="symbol-search" role="search" onSubmit={(event) => event.preventDefault()}>
            <label className="search-field">
              <Search size={14} aria-hidden="true" />
              <span className="visually-hidden">Search symbols</span>
              <input
                type="search"
                value={draft}
                maxLength={200}
                placeholder="Search symbols by name, e.g. Router.handle"
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
            <label>
              <span className="visually-hidden">Kind</span>
              <select value={kind} onChange={(event) => setKind(event.target.value)}>
                <option value="">All kinds</option>
                {SYMBOL_KINDS.map((value) => (
                  <option key={value} value={value}>{value}</option>
                ))}
              </select>
            </label>
          </form>

          {load.state === 'loading' ? <LoadingState label="Searching…" /> : null}
          {load.state === 'error' ? <ExplorerError error={load.error} repositoryId={repositoryId} onRetry={() => setAttempt((value) => value + 1)} /> : null}
          {load.state === 'ready' && load.symbols.length === 0 ? (
            q.trim() || kind ? (
              <EmptyState title="No matching symbols">
                Names match as case-insensitive substrings of the qualified name (for example <code>Router.handle</code>). Try a shorter part of the name
                {kind ? ', or All kinds' : ''}.
              </EmptyState>
            ) : (
              <EmptyState title="No symbols in this repository">Symbols come from analyzed JavaScript and TypeScript files.</EmptyState>
            )
          ) : null}
          {load.state === 'ready' && load.symbols.length > 0 ? (
            <>
              <p className="search-summary" role="status">
                {searchSummary(load.symbols.length, load.nextCursor !== null, q.trim(), kind)}
              </p>
              <ul className="symbol-list search-results" aria-label="Symbols">
                {load.symbols.map((symbol, index) => (
                  <li key={`${index}:${symbol.path}:${symbol.qualifiedName}`}>
                    <Link to={codeLink(symbol)}>
                      <span className={`kind kind-${symbol.kind}`}>{symbol.kind}</span>
                      <code>{symbol.qualifiedName}</code>
                      <span className="entry-meta">{symbol.path}:{symbol.startLine}</span>
                    </Link>
                    {symbol.signature ? <code className="signature">{symbol.signature}</code> : null}
                  </li>
                ))}
              </ul>
              {load.nextCursor ? (
                <button type="button" className="quiet-button load-more" onClick={() => void loadMore()} disabled={load.loadingMore}>
                  {load.loadingMore ? 'Loading…' : 'Load more'}
                </button>
              ) : null}
            </>
          ) : null}
        </>
      )}
    </ExplorerLayout>
  );
}
