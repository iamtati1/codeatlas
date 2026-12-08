import { ArrowLeft } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { api } from '../api/client';
import type { Snapshot } from '../api/types';
import { FileDependenciesView } from '../components/dependencies/FileDependenciesView';
import { FileSearch, type SearchableFile } from '../components/dependencies/FileSearch';
import { dependencyLinks, type DependencyLinks } from '../components/dependencies/links';
import { RepositoryDependencyOverview, type OverviewLoad } from '../components/dependencies/RepositoryDependencyOverview';
import { ExplorerLayout } from '../components/explorer/ExplorerLayout';
import { SnapshotNotice, useSnapshotTracker } from '../components/explorer/SnapshotNotice';

/**
 * `/repositories/:id/dependencies?file=<path>&types=hide`: the dependency graph.
 *
 * A file search sits above everything. Without `file`: the whole graph when
 * it is small enough, or suggested files to start from, then totals, cycles
 * and the most-connected files. With `file`: that file's graph (importers,
 * the file, its imports), lists, references and cycle.
 */
export function RepositoryDependenciesPage() {
  const { repositoryId = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const file = searchParams.get('file') || null;
  const hideTypeOnly = searchParams.get('types') === 'hide';
  const links = useMemo(() => dependencyLinks(repositoryId, hideTypeOnly), [repositoryId, hideTypeOnly]);

  const tracker = useSnapshotTracker();
  const [generation, setGeneration] = useState(0);

  function setHideTypeOnly(hide: boolean) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (hide) next.set('types', 'hide');
        else next.delete('types');
        return next;
      },
      { replace: true }
    );
  }

  return (
    <ExplorerLayout repositoryId={repositoryId}>
      {() => (
        <div key={generation} className="dependencies-page">
          {tracker.changed ? (
            <SnapshotNotice
              onRefresh={() => {
                tracker.reset();
                setGeneration((value) => value + 1);
              }}
            />
          ) : null}
          <DependencyExplorer
            repositoryId={repositoryId}
            file={file}
            hideTypeOnly={hideTypeOnly}
            onHideTypeOnly={setHideTypeOnly}
            links={links}
            onSnapshot={tracker.observe}
          />
        </div>
      )}
    </ExplorerLayout>
  );
}

function DependencyExplorer({
  repositoryId,
  file,
  hideTypeOnly,
  onHideTypeOnly,
  links,
  onSnapshot,
}: {
  repositoryId: string;
  file: string | null;
  hideTypeOnly: boolean;
  onHideTypeOnly: (hide: boolean) => void;
  links: DependencyLinks;
  onSnapshot: (snapshot: Snapshot) => void;
}) {
  // Loaded once per repository and shared: the overview shows it, and the
  // file search searches its files, also while a single file is focused.
  const [overview, setOverview] = useState<OverviewLoad>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setOverview({ state: 'loading' });
    api
      .getDependencyOverview(repositoryId)
      .then((data) => {
        if (cancelled) return;
        onSnapshot(data.snapshot);
        setOverview({ state: 'ready', data });
      })
      .catch((error: unknown) => !cancelled && setOverview({ state: 'error', error }));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, attempt, onSnapshot]);

  const searchable: SearchableFile[] | null =
    overview.state === 'ready' ? (overview.data.complete ? overview.data.nodes : overview.data.topFiles) : null;

  return (
    <>
      <div className="graph-toolbar">
        <FileSearch
          files={searchable}
          state={overview.state === 'ready' ? 'ready' : overview.state === 'loading' ? 'loading' : 'unavailable'}
          links={links}
        />
        <label className="toggle">
          <input type="checkbox" checked={hideTypeOnly} onChange={(event) => onHideTypeOnly(event.target.checked)} />
          Hide type-only imports
        </label>
      </div>

      {file ? (
        <>
          <Link to={links.overview()} className="inline-link graph-back">
            <ArrowLeft size={14} aria-hidden="true" /> All dependencies
          </Link>
          <FileDependenciesView
            key={file}
            repositoryId={repositoryId}
            path={file}
            hideTypeOnly={hideTypeOnly}
            links={links}
            onSnapshot={onSnapshot}
          />
        </>
      ) : (
        <RepositoryDependencyOverview
          repositoryId={repositoryId}
          load={overview}
          onRetry={() => setAttempt((value) => value + 1)}
          hideTypeOnly={hideTypeOnly}
          links={links}
        />
      )}
    </>
  );
}
