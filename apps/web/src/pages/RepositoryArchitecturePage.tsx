import { AlertTriangle, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { api } from '../api/client';
import type { ArchitectureOverview } from '../api/types';
import {
  DependencySection,
  HealthSection,
  LanguageSection,
  SummarySection,
  SymbolSection,
} from '../components/architecture/ArchitectureSections';
import { TruncatedTreeNotice } from '../components/dependencies/TruncatedTreeNotice';
import { ExplorerError } from '../components/explorer/ExplorerError';
import { ExplorerLayout } from '../components/explorer/ExplorerLayout';
import { EmptyState, LoadingState } from '../components/states';
import { formatDateTime, shortSha } from '../lib/format';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; data: ArchitectureOverview };

/**
 * `/repositories/:id/architecture`: repository-wide metrics for the latest
 * successful analysis, loaded in one request (so from one snapshot). A newer
 * run that is in progress or failed is mentioned, never mixed in.
 */
export function RepositoryArchitecturePage() {
  const { repositoryId = '' } = useParams();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoad({ state: 'loading' });
    api
      .getArchitecture(repositoryId)
      .then((data) => {
        if (!cancelled) setLoad({ state: 'ready', data });
      })
      .catch((error: unknown) => !cancelled && setLoad({ state: 'error', error }));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, attempt]);

  const base = `/repositories/${repositoryId}`;
  const codeLink = (path: string) => `${base}/code?${new URLSearchParams({ file: path }).toString()}`;
  const dependenciesLink = (path?: string) =>
    path ? `${base}/dependencies?${new URLSearchParams({ file: path }).toString()}` : `${base}/dependencies`;

  return (
    <ExplorerLayout repositoryId={repositoryId}>
      {() => (
        <div className="architecture-page">
          {load.state === 'loading' ? <LoadingState label="Loading architecture overview…" /> : null}
          {load.state === 'error' ? (
            <ExplorerError error={load.error} repositoryId={repositoryId} onRetry={() => setAttempt((value) => value + 1)} />
          ) : null}
          {load.state === 'ready' ? (
            <Overview data={load.data} codeLink={codeLink} dependenciesLink={dependenciesLink} />
          ) : null}
        </div>
      )}
    </ExplorerLayout>
  );
}

function Overview({
  data,
  codeLink,
  dependenciesLink,
}: {
  data: ArchitectureOverview;
  codeLink: (path: string) => string;
  dependenciesLink: (path?: string) => string;
}) {
  const { snapshot, latestRun } = data;

  return (
    <>
      <p className="subtitle snapshot-line">
        Analysis of commit <code>{shortSha(snapshot.commitSha)}</code>, completed {formatDateTime(snapshot.completedAt)}.
      </p>

      {latestRun && !latestRun.isSnapshot ? (
        <div className="notice compact" role="status">
          {latestRun.status === 'failed' ? <AlertTriangle size={14} aria-hidden="true" /> : <Loader2 size={14} aria-hidden="true" />}
          <p>
            {latestRun.status === 'failed'
              ? `The most recent analysis failed${latestRun.errorSummary ? `: ${latestRun.errorSummary}` : ''}. `
              : 'A newer analysis is in progress. '}
            This page shows the last successful analysis.
          </p>
        </div>
      ) : null}

      {!data.complete ? <TruncatedTreeNotice /> : null}

      {data.files.stored === 0 ? (
        <EmptyState title="This snapshot has no files" />
      ) : (
        <>
          <SummarySection data={data} />
          <LanguageSection data={data} />
          <SymbolSection data={data} codeLink={codeLink} />
          <DependencySection data={data} dependenciesLink={dependenciesLink} />
          <HealthSection data={data} codeLink={codeLink} />
        </>
      )}
    </>
  );
}
