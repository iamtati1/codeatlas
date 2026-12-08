import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api/client';
import type { IngestionJob, Repository } from '../api/types';
import { IngestionStatus, isActive } from '../components/IngestionStatus';
import { IngestRepositoryForm } from '../components/IngestRepositoryForm';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { useDemoAccess } from '../lib/demo-access';
import { useDocumentTitle } from '../lib/document-title';
import { formatDateTime, runLabel } from '../lib/format';

type Load<T> = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; data: T };

export function RepositoriesPage({ pollIntervalMs }: { pollIntervalMs?: number }) {
  const [repositories, setRepositories] = useState<Load<Repository[]>>({ state: 'loading' });
  const [jobs, setJobs] = useState<IngestionJob[]>([]);
  const { readOnly } = useDemoAccess();
  useDocumentTitle('Repositories');

  const load = useCallback(async () => {
    try {
      const [{ repositories: list }, { jobs: recent }] = await Promise.all([
        api.listRepositories(),
        api.listIngestions(20),
      ]);
      setRepositories({ state: 'ready', data: list });
      // Keep jobs already shown; add active ones (e.g. after a reload).
      setJobs((current) => mergeJobs(current, recent.filter(isActive)));
    } catch (error) {
      setRepositories({ state: 'error', error });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(() => {
    api
      .listRepositories()
      .then(({ repositories: list }) => setRepositories({ state: 'ready', data: list }))
      .catch((error: unknown) => setRepositories({ state: 'error', error }));
  }, []);

  return (
    <section className="page">
      <div className="welcome-row">
        <div>
          <h1>Repositories</h1>
          <p className="subtitle">
            {readOnly
              ? 'Explore a repository CodeAtlas has analyzed: its files, symbols, and dependencies.'
              : 'Ingest a repository to analyze its files, symbols, and dependencies.'}
          </p>
        </div>
      </div>

      <IngestRepositoryForm onQueued={(job) => setJobs((current) => mergeJobs(current, [job]))} />

      {jobs.length > 0 ? (
        <div className="job-list" aria-label="Ingestions">
          {jobs.map((job) => (
            <IngestionStatus key={job.id} job={job} onFinished={refresh} pollIntervalMs={pollIntervalMs} />
          ))}
        </div>
      ) : null}

      <div className="section-heading"><div><h2>Your repositories</h2></div></div>

      {repositories.state === 'loading' ? <LoadingState label="Loading repositories…" /> : null}
      {repositories.state === 'error' ? (
        <ErrorState
          error={repositories.error}
          onRetry={() => {
            setRepositories({ state: 'loading' });
            void load();
          }}
        />
      ) : null}
      {repositories.state === 'ready' && repositories.data.length === 0 ? (
        <EmptyState title="No repositories yet">Ingest a public GitHub repository above to get started.</EmptyState>
      ) : null}
      {repositories.state === 'ready' && repositories.data.length > 0 ? (
        <ul className="repository-list">
          {repositories.data.map((repository) => (
            <li key={repository.id}>
              <Link to={`/repositories/${repository.id}`} className="repository-row panel">
                <div>
                  <strong>{repository.fullName}</strong>
                  <span>
                    {repository.activeJob
                      ? 'Ingestion in progress'
                      : repository.latestSucceededRun
                        ? `Analyzed ${formatDateTime(repository.latestSucceededRun.completedAt)}`
                        : 'Not analyzed yet'}
                  </span>
                </div>
                <span className={`badge ${repository.latestRun?.status ?? 'none'}`}>{runLabel(repository.latestRun)}</span>
                <ChevronRight size={16} aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function mergeJobs(current: IngestionJob[], incoming: IngestionJob[]): IngestionJob[] {
  const known = new Set(current.map((job) => job.id));
  return [...incoming.filter((job) => !known.has(job.id)), ...current];
}
