import { FileText, Folder } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { DirectoryEntry, Snapshot } from '../../api/types';
import { EmptyState, LoadingState } from '../states';
import { ExplorerError, isSnapshotChanged } from './ExplorerError';

const STATUS_LABELS: Partial<Record<string, string>> = {
  binary: 'binary',
  empty: 'empty',
  oversized: 'too large',
  skipped: 'not analyzed',
  failed: 'analysis failed',
  timed_out: 'analysis timed out',
  not_in_snapshot: 'not in snapshot',
};

type Load =
  | { state: 'loading' }
  | { state: 'error'; error: unknown }
  | { state: 'ready'; entries: DirectoryEntry[]; nextCursor: string | null; loadingMore: boolean };

interface DirectoryListingProps {
  repositoryId: string;
  path: string;
  selectedFile: string | null;
  /** Builds the explorer URL for a directory and optional file. */
  linkTo: (directory: string, file?: string) => string;
  onSnapshot: (snapshot: Snapshot) => void;
}

/** One directory level, loaded on demand, with "Load more" for large folders. */
export function DirectoryListing({ repositoryId, path, selectedFile, linkTo, onSnapshot }: DirectoryListingProps) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  const fetchPage = useCallback(
    async (cursor?: string) => {
      const page = await api.getTree(repositoryId, path, cursor);
      onSnapshot(page.snapshot);
      return page;
    },
    [repositoryId, path, onSnapshot]
  );

  useEffect(() => {
    let cancelled = false;
    setLoad({ state: 'loading' });
    fetchPage()
      .then((page) => !cancelled && setLoad({ state: 'ready', entries: page.entries, nextCursor: page.nextCursor, loadingMore: false }))
      .catch((error: unknown) => !cancelled && setLoad({ state: 'error', error }));
    return () => {
      cancelled = true;
    };
  }, [fetchPage, attempt]);

  async function loadMore() {
    if (load.state !== 'ready' || !load.nextCursor) return;
    setLoad({ ...load, loadingMore: true });
    try {
      const page = await fetchPage(load.nextCursor);
      setLoad({ state: 'ready', entries: [...load.entries, ...page.entries], nextCursor: page.nextCursor, loadingMore: false });
    } catch (error) {
      if (isSnapshotChanged(error)) {
        // The repository was re-analyzed between pages: start over on the new snapshot.
        setAttempt((value) => value + 1);
      } else {
        setLoad({ state: 'error', error });
      }
    }
  }

  if (load.state === 'loading') return <LoadingState label="Loading folder…" />;
  if (load.state === 'error') return <ExplorerError error={load.error} repositoryId={repositoryId} onRetry={() => setAttempt((value) => value + 1)} />;
  if (load.entries.length === 0) return <EmptyState title="This folder is empty" />;

  return (
    <div className="directory-listing">
      <ul aria-label={path ? `Contents of ${path}` : 'Repository root'}>
        {load.entries.map((entry) => {
          const selected = entry.type === 'file' && entry.path === selectedFile;
          const note = entry.type === 'file' ? STATUS_LABELS[entry.status ?? ''] : undefined;
          return (
            <li key={entry.path}>
              <Link
                to={entry.type === 'directory' ? linkTo(entry.path) : linkTo(path, entry.path)}
                className={`entry ${selected ? 'selected' : ''}`}
                aria-current={selected ? 'page' : undefined}
              >
                {entry.type === 'directory' ? <Folder size={15} aria-hidden="true" /> : <FileText size={15} aria-hidden="true" />}
                <span className="entry-name">{entry.name}</span>
                {entry.type === 'directory' ? <span className="entry-meta">{entry.fileCount} files</span> : null}
                {note ? <span className="entry-meta">{note}</span> : null}
              </Link>
            </li>
          );
        })}
      </ul>
      {load.nextCursor ? (
        <button type="button" className="quiet-button" onClick={() => void loadMore()} disabled={load.loadingMore}>
          {load.loadingMore ? 'Loading…' : 'Load more'}
        </button>
      ) : null}
    </div>
  );
}
