import { ChevronRight, Network } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api/client';
import type { Repository } from '../api/types';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { useDocumentTitle } from '../lib/document-title';
import { formatDateTime } from '../lib/format';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; data: Repository[] };

/**
 * `/graph`: the Dependency graph destination when no repository is open.
 * Graphs are per repository, so this asks which one to explore.
 */
export function DependencyGraphPage() {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  useDocumentTitle('Dependency graph');

  const fetchRepositories = useCallback(() => {
    setLoad({ state: 'loading' });
    api
      .listRepositories()
      .then(({ repositories }) => setLoad({ state: 'ready', data: repositories }))
      .catch((error: unknown) => setLoad({ state: 'error', error }));
  }, []);

  useEffect(() => fetchRepositories(), [fetchRepositories]);

  return (
    <section className="page">
      <div className="welcome-row">
        <div>
          <h1>Dependency graph</h1>
          <p className="subtitle">
            See which files import which: pick a repository, then search for any file to draw its importers and imports.
          </p>
        </div>
      </div>

      <div className="section-heading"><div><h2>Choose a repository</h2></div></div>

      {load.state === 'loading' ? <LoadingState label="Loading repositories…" /> : null}
      {load.state === 'error' ? <ErrorState error={load.error} onRetry={fetchRepositories} /> : null}
      {load.state === 'ready' && load.data.length === 0 ? (
        <EmptyState title="No repositories yet">
          Add a public GitHub repository under <Link to="/repositories">Repositories</Link>. Its dependency graph is ready as soon as
          the first analysis finishes.
        </EmptyState>
      ) : null}
      {load.state === 'ready' && load.data.length > 0 ? (
        <ul className="repository-list" aria-label="Repositories">
          {load.data.map((repository) => {
            const analyzed = repository.latestSucceededRun !== null;
            return (
              <li key={repository.id}>
                <Link
                  to={analyzed ? `/repositories/${repository.id}/dependencies` : `/repositories/${repository.id}`}
                  className="repository-row panel"
                >
                  <div>
                    <strong>{repository.fullName}</strong>
                    <span>
                      {analyzed
                        ? `Analyzed ${formatDateTime(repository.latestSucceededRun!.completedAt)}`
                        : repository.activeJob
                          ? 'Ingestion in progress: the graph is ready when it finishes'
                          : 'Not analyzed yet: open it to start an analysis'}
                    </span>
                  </div>
                  {analyzed ? (
                    <span className="graph-open">
                      <Network size={14} aria-hidden="true" /> Open graph
                    </span>
                  ) : null}
                  <ChevronRight size={16} aria-hidden="true" />
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
