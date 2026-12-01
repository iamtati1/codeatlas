import { RefreshCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { DependencyOverview, Snapshot } from '../../api/types';
import { LAYERED } from '../../lib/layered-layout';
import { ExplorerError } from '../explorer/ExplorerError';
import { EmptyState, LoadingState } from '../states';
import { LayeredGraph } from './LayeredGraph';
import type { DependencyLinks } from './links';
import { TruncatedTreeNotice } from './TruncatedTreeNotice';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; data: DependencyOverview };

const MOST_CONNECTED = 20;

/** Repository-wide totals, cycles, most-connected files, and (when small) the whole graph. */
export function RepositoryDependencyOverview({
  repositoryId,
  hideTypeOnly,
  links,
  onSnapshot,
}: {
  repositoryId: string;
  hideTypeOnly: boolean;
  links: DependencyLinks;
  onSnapshot: (snapshot: Snapshot) => void;
}) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoad({ state: 'loading' });
    api
      .getDependencyOverview(repositoryId)
      .then((data) => {
        if (cancelled) return;
        onSnapshot(data.snapshot);
        setLoad({ state: 'ready', data });
      })
      .catch((error: unknown) => !cancelled && setLoad({ state: 'error', error }));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, attempt, onSnapshot]);

  if (load.state === 'loading') return <LoadingState label="Loading dependency graph…" />;
  if (load.state === 'error') {
    return <ExplorerError error={load.error} repositoryId={repositoryId} onRetry={() => setAttempt((value) => value + 1)} />;
  }

  const { data } = load;
  const { totals } = data;

  const mostConnected = data.complete
    ? [...data.nodes]
        .sort((left, right) => right.incoming + right.outgoing - (left.incoming + left.outgoing) || (left.path < right.path ? -1 : 1))
        .slice(0, MOST_CONNECTED)
    : data.topFiles.slice(0, MOST_CONNECTED);

  const edges = hideTypeOnly ? data.edges.filter((edge) => !edge.typeOnly) : data.edges;
  const drawable = data.complete && data.nodes.length > 0 && data.nodes.length <= LAYERED.maxNodes;

  return (
    <div className="dependency-overview">
      {data.snapshot.treeTruncated ? <TruncatedTreeNotice /> : null}

      <div className="stats-grid dependency-stats">
        <div className="stat-card">
          <div className="stat-label">Files with dependencies</div>
          <div className="stat-value compact">{totals.nodes}</div>
          <div className="stat-note">{totals.filesWithoutEdges} other files have none</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Internal imports</div>
          <div className="stat-value compact">{totals.edges}</div>
          <div className="stat-note">file-to-file edges</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Cycles</div>
          <div className="stat-value compact">{totals.cycles ?? '—'}</div>
          <div className="stat-note">{data.cyclesComputed ? 'groups of files that import each other' : 'not computed (too many dependencies)'}</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Other references</div>
          <div className="stat-value compact">{totals.references.external + totals.references.unresolved}</div>
          <div className="stat-note">
            {totals.references.external} external · {totals.references.unresolved} unresolved
          </div>
        </div>
      </div>

      {totals.edges === 0 ? (
        <EmptyState title="No internal dependencies">
          No file in this repository imports another file in it. Files may still use external packages.
        </EmptyState>
      ) : (
        <>
          {!data.complete ? (
            <div className="notice compact" role="note">
              <p>
                This repository has {totals.nodes} connected files and {totals.edges} imports, more than the {data.limits.nodes} files
                and {data.limits.edges} imports that can be shown at once. Choose a file below to explore its dependencies.
              </p>
            </div>
          ) : null}

          {drawable ? (
            <section className="dependency-section" aria-labelledby="deps-graph">
              <h3 id="deps-graph">Graph</h3>
              <p className="explorer-hint">Files import the files to their right. Select a file to focus on it.</p>
              <LayeredGraph nodes={data.nodes} edges={edges} links={links} />
            </section>
          ) : data.complete ? (
            <p className="explorer-hint">
              The graph has more than {LAYERED.maxNodes} files, too many to draw clearly. Choose a file to see its neighbors.
            </p>
          ) : null}

          <div className="dependency-columns">
            <section className="dependency-section" aria-labelledby="deps-cycles">
              <h3 id="deps-cycles">
                Cycles <span className="count">{totals.cycles ?? '—'}</span>
              </h3>
              {!data.cyclesComputed ? (
                <p className="explorer-hint">Not computed: this repository has too many dependencies to check on every request.</p>
              ) : data.cycles.length === 0 ? (
                <p className="explorer-hint">No files import each other in a loop.</p>
              ) : (
                <ul className="dependency-list">
                  {data.cycles.map((cycle) => (
                    <li key={cycle.id}>
                      <details>
                        <summary>
                          <RefreshCcw size={12} aria-hidden="true" /> {cycle.size} files, starting with <code>{cycle.paths[0]}</code>
                          {cycle.typeOnlyDependent ? <span className="tag type-only">type-only cycle</span> : null}
                        </summary>
                        <ul className="dependency-list compact">
                          {cycle.paths.map((path) => (
                            <li key={path}>
                              <Link to={links.focus(path)}>{path}</Link>
                            </li>
                          ))}
                        </ul>
                        {!cycle.complete ? <p className="explorer-hint">Showing {cycle.paths.length} of {cycle.size} files.</p> : null}
                      </details>
                    </li>
                  ))}
                </ul>
              )}
              {totals.cycles !== null && totals.cycles > data.cycles.length ? (
                <p className="explorer-hint">Showing the {data.cycles.length} largest cycles.</p>
              ) : null}
            </section>

            <section className="dependency-section" aria-labelledby="deps-connected">
              <h3 id="deps-connected">Most connected files</h3>
              <ul className="dependency-list">
                {mostConnected.map((file) => (
                  <li key={file.path}>
                    <div className="dependency-row">
                      <Link to={links.focus(file.path)} className="dependency-path">
                        {file.path}
                      </Link>
                    </div>
                    <span className="entry-meta">
                      imported by {file.incoming} · imports {file.outgoing}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
