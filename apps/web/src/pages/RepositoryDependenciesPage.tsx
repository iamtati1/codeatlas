import { ArrowLeft } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { FileDependenciesView } from '../components/dependencies/FileDependenciesView';
import { dependencyLinks } from '../components/dependencies/links';
import { ExplorerLayout } from '../components/explorer/ExplorerLayout';
import { SnapshotNotice, useSnapshotTracker } from '../components/explorer/SnapshotNotice';

/**
 * `/repositories/:id/dependencies?file=<path>&types=hide`
 *
 * Without `file`: a prompt to choose a file.
 * With `file`: that file's importers, imports, references and cycle.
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

          <div className="dependency-toolbar">
            {file ? (
              <Link to={links.overview()} className="inline-link">
                <ArrowLeft size={14} aria-hidden="true" /> All dependencies
              </Link>
            ) : (
              <span />
            )}
            <label className="toggle">
              <input type="checkbox" checked={hideTypeOnly} onChange={(event) => setHideTypeOnly(event.target.checked)} />
              Hide type-only imports
            </label>
          </div>

          {file ? (
            <FileDependenciesView
              key={file}
              repositoryId={repositoryId}
              path={file}
              hideTypeOnly={hideTypeOnly}
              links={links}
              onSnapshot={tracker.observe}
            />
          ) : (
            <p className="explorer-hint">Open a file from the Code tab, or add <code>?file=</code> to this URL, to see its dependencies.</p>
          )}
        </div>
      )}
    </ExplorerLayout>
  );
}
