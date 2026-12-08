import { Network, RefreshCcw } from 'lucide-react';
import { Link } from 'react-router';
import type { DependencyOverview } from '../../api/types';
import { LAYERED } from '../../lib/layered-layout';
import { ExplorerError } from '../explorer/ExplorerError';
import { EmptyState, LoadingState } from '../states';
import { LayeredGraph } from './LayeredGraph';
import type { DependencyLinks } from './links';
import { TruncatedTreeNotice } from './TruncatedTreeNotice';

export type OverviewLoad = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; data: DependencyOverview };

const MOST_CONNECTED = 20;
const SUGGESTED = 8;

/** Files ranked by how many files they import or are imported by. */
export function mostConnectedFiles(data: DependencyOverview, limit: number) {
  return data.complete
    ? [...data.nodes]
        .sort((left, right) => right.incoming + right.outgoing - (left.incoming + left.outgoing) || (left.path < right.path ? -1 : 1))
        .slice(0, limit)
    : data.topFiles.slice(0, limit);
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * The repository's dependency graph: drawn whole when it is small enough,
 * otherwise an invitation to explore it one file at a time. Totals, cycles
 * and the most-connected list follow, as supporting detail.
 */
export function RepositoryDependencyOverview({
  repositoryId,
  load,
  onRetry,
  hideTypeOnly,
  links,
}: {
  repositoryId: string;
  load: OverviewLoad;
  onRetry: () => void;
  hideTypeOnly: boolean;
  links: DependencyLinks;
}) {
  if (load.state === 'loading') return <LoadingState label="Loading dependency graph…" />;
  if (load.state === 'error') return <ExplorerError error={load.error} repositoryId={repositoryId} onRetry={onRetry} />;

  const { data } = load;
  const { totals } = data;
  const mostConnected = mostConnectedFiles(data, MOST_CONNECTED);
  const suggestions = mostConnected.slice(0, SUGGESTED);
  const edges = hideTypeOnly ? data.edges.filter((edge) => !edge.typeOnly) : data.edges;
  const drawable = data.complete && data.nodes.length > 0 && data.nodes.length <= LAYERED.maxNodes;

  return (
    <div className="dependency-overview">
      {data.snapshot.treeTruncated ? <TruncatedTreeNotice /> : null}

      {totals.edges === 0 ? (
        <EmptyState title="No internal dependencies">
          No file in this repository imports another file in it. Files may still use external packages.
        </EmptyState>
      ) : drawable ? (
        <section className="graph-stage" aria-labelledby="deps-graph">
          <div className="graph-stage-heading">
            <Network size={18} aria-hidden="true" />
            <div>
              <h2 id="deps-graph">Repository graph</h2>
              <p>
                {plural(totals.nodes, 'file')} and {plural(totals.edges, 'import')}. Files import the files to their right. Select a file
                to focus on it, or search for one above.
              </p>
            </div>
          </div>
          <LayeredGraph nodes={data.nodes} edges={edges} links={links} />
          <p className="graph-narrow-hint">Widen the window to see the drawing. The lists below show the same relationships.</p>
        </section>
      ) : (
        <section className="graph-stage graph-start" aria-labelledby="deps-start">
          <div className="graph-stage-heading">
            <Network size={18} aria-hidden="true" />
            <div>
              <h2 id="deps-start">Explore the graph one file at a time</h2>
              {data.complete ? (
                <p>
                  This repository has {totals.nodes} connected files, more than the {LAYERED.maxNodes} that can be drawn clearly at once, so
                  CodeAtlas draws the graph around one file at a time. All {totals.edges} {totals.edges === 1 ? 'dependency is' : 'dependencies are'} loaded: search for a file
                  above, or start from one of the most connected files.
                </p>
              ) : (
                <p>
                  This repository has {totals.nodes} connected files and {totals.edges} imports, more than the {data.limits.nodes} files
                  and {data.limits.edges} imports that can be shown at once. Every file's own graph is still available: start from one of
                  the most connected files below.
                </p>
              )}
            </div>
          </div>
          <ul className="graph-suggestions" aria-label="Suggested files">
            {suggestions.map((file) => {
              const slash = file.path.lastIndexOf('/');
              return (
                <li key={file.path}>
                  <Link to={links.focus(file.path)} title={file.path}>
                    <span className="suggestion-name">{file.path.slice(slash + 1)}</span>
                    <span className="suggestion-dir">{slash > 0 ? file.path.slice(0, slash) : 'repository root'}</span>
                    <span className="entry-meta">
                      imported by {file.incoming} · imports {file.outgoing}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section className="dependency-summary" aria-labelledby="deps-summary">
        <h2 id="deps-summary" className="summary-heading">Repository summary</h2>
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
      </section>

      {totals.edges > 0 ? (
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
      ) : null}
    </div>
  );
}
