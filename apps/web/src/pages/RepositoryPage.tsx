import { ArrowLeft, ExternalLink, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useDemoAccess } from '../lib/demo-access';
import { useDocumentTitle } from '../lib/document-title';
import { api, ApiError, inProgressJobId } from '../api/client';
import type { IngestionJob, Repository } from '../api/types';
import { RepositoryTabs } from '../components/explorer/RepositoryTabs';
import { IngestionStatus } from '../components/IngestionStatus';
import { EmptyState, ErrorState, errorMessage, LoadingState } from '../components/states';
import { formatDateTime, runLabel, shortSha } from '../lib/format';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; repository: Repository };

export function RepositoryPage({ pollIntervalMs }: { pollIntervalMs?: number }) {
  const { repositoryId = '' } = useParams();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [job, setJob] = useState<IngestionJob | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [queuing, setQueuing] = useState(false);
  const { readOnly } = useDemoAccess();
  useDocumentTitle(load.state === 'ready' ? `${load.repository.fullName} · Overview` : 'Repository');

  const fetchRepository = useCallback(async () => {
    try {
      const repository = await api.getRepository(repositoryId);
      setLoad({ state: 'ready', repository });
      setJob((current) => current ?? repository.activeJob);
    } catch (error) {
      setLoad({ state: 'error', error });
    }
  }, [repositoryId]);

  useEffect(() => {
    setLoad({ state: 'loading' });
    setJob(null);
    void fetchRepository();
  }, [fetchRepository]);

  async function reingest() {
    setQueuing(true);
    setActionError(null);

    try {
      setJob((await api.reingestRepository(repositoryId)).job);
    } catch (error) {
      const existing = inProgressJobId(error);

      try {
        if (!existing) {
          throw error;
        }
        setJob((await api.getIngestion(existing)).job);
      } catch (reportedError) {
        setActionError(reportedError);
      }
    } finally {
      setQueuing(false);
    }
  }

  if (load.state === 'loading') {
    return <section className="page"><LoadingState label="Loading repository…" /></section>;
  }

  if (load.state === 'error') {
    const notFound = load.error instanceof ApiError && load.error.status === 404;
    return (
      <section className="page">
        <BackLink />
        {notFound ? (
          <EmptyState title="Repository not found">It does not exist, or it belongs to another user.</EmptyState>
        ) : (
          <ErrorState error={load.error} onRetry={() => void fetchRepository()} />
        )}
      </section>
    );
  }

  const { repository } = load;
  const succeeded = repository.latestSucceededRun;
  const latest = repository.latestRun;
  const jobActive = job?.status === 'queued' || job?.status === 'running';

  return (
    <section className="page">
      <BackLink />
      <div className="welcome-row">
        <div>
          <h1>{repository.fullName}</h1>
          <p className="subtitle">
            {repository.description ?? 'No description.'}{' '}
            <a href={repository.htmlUrl} target="_blank" rel="noreferrer" className="inline-link">
              View on GitHub <ExternalLink size={12} aria-hidden="true" />
            </a>
          </p>
        </div>
        {readOnly ? null : (
          <button type="button" className="primary-button" onClick={() => void reingest()} disabled={queuing || jobActive}>
            <RefreshCw size={16} aria-hidden="true" /> {jobActive ? 'Ingestion in progress' : 'Re-ingest'}
          </button>
        )}
      </div>

      <RepositoryTabs repositoryId={repository.id} />

      {actionError ? <p className="form-message error" role="alert">{errorMessage(actionError)}</p> : null}

      {job ? (
        <div className="job-list">
          <IngestionStatus
            key={job.id}
            job={job}
            onFinished={(finished) => {
              // Adopt the final state so the page stops treating the job as active.
              setJob(finished);
              void fetchRepository();
            }}
            pollIntervalMs={pollIntervalMs}
          />
        </div>
      ) : null}

      <div className="stats-grid run-grid">
        <div className="stat-card">
          <div className="stat-label">Latest successful analysis</div>
          <div className="stat-value compact">{succeeded ? shortSha(succeeded.commitSha) : 'None yet'}</div>
          <div className="stat-note">{succeeded ? formatDateTime(succeeded.completedAt) : 'Ingest the repository to analyze it.'}</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Latest run</div>
          <div className="stat-value compact">{runLabel(latest)}</div>
          <div className="stat-note">{latest?.status === 'failed' && latest.errorSummary ? latest.errorSummary : formatDateTime(latest?.completedAt ?? latest?.startedAt ?? null)}</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Default branch</div>
          <div className="stat-value compact">{repository.defaultBranch}</div>
          <div className="stat-note">{repository.visibility}</div>
        </div>
      </div>
    </section>
  );
}

function BackLink() {
  return (
    <Link to="/repositories" className="inline-link back-link">
      <ArrowLeft size={14} aria-hidden="true" /> All repositories
    </Link>
  );
}
