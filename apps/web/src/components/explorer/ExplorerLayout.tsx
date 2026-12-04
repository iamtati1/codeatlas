import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { api, ApiError } from '../../api/client';
import type { Repository } from '../../api/types';
import { repositorySection, useDocumentTitle } from '../../lib/document-title';
import { shortSha } from '../../lib/format';
import { EmptyState, ErrorState, LoadingState } from '../states';
import { RepositoryTabs } from './RepositoryTabs';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; repository: Repository };

/** Back link, repository title, and section tabs shared by the Code and Symbols pages. */
export function ExplorerLayout({ repositoryId, children }: { repositoryId: string; children: (repository: Repository) => ReactNode }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const section = repositorySection(useLocation().pathname);
  useDocumentTitle(load.state === 'ready' ? `${load.repository.fullName} · ${section}` : section);

  const fetchRepository = useCallback(() => {
    setLoad({ state: 'loading' });
    api
      .getRepository(repositoryId)
      .then((repository) => setLoad({ state: 'ready', repository }))
      .catch((error: unknown) => setLoad({ state: 'error', error }));
  }, [repositoryId]);

  useEffect(fetchRepository, [fetchRepository]);

  return (
    <section className="page explorer-page">
      <Link to="/repositories" className="inline-link back-link">
        <ArrowLeft size={14} aria-hidden="true" /> All repositories
      </Link>
      {load.state === 'loading' ? <LoadingState label="Loading repository…" /> : null}
      {load.state === 'error' ? (
        load.error instanceof ApiError && load.error.status === 404 ? (
          <EmptyState title="Repository not found">It does not exist, or it belongs to another user.</EmptyState>
        ) : (
          <ErrorState error={load.error} onRetry={fetchRepository} />
        )
      ) : null}
      {load.state === 'ready' ? (
        <>
          <div className="explorer-title">
            <h1>{load.repository.fullName}</h1>
            {load.repository.latestSucceededRun ? (
              <span className="subtitle">Analyzed at {shortSha(load.repository.latestSucceededRun.commitSha)}</span>
            ) : null}
          </div>
          <RepositoryTabs repositoryId={repositoryId} />
          {children(load.repository)}
        </>
      ) : null}
    </section>
  );
}
