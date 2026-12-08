import { FileCode2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { FileDependencies, Snapshot } from '../../api/types';
import { FILE_STATUS_LABELS } from '../../lib/file-status';
import { ExplorerError } from '../explorer/ExplorerError';
import { LoadingState } from '../states';
import { CyclePanel, NeighborList, ReferenceSummary } from './DependencyLists';
import type { DependencyLinks } from './links';
import { NeighborhoodGraph } from './NeighborhoodGraph';
import { TruncatedTreeNotice } from './TruncatedTreeNotice';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; data: FileDependencies };

/** One file's immediate neighborhood: graph, lists, references and cycle. */
export function FileDependenciesView({
  repositoryId,
  path,
  hideTypeOnly,
  links,
  onSnapshot,
}: {
  repositoryId: string;
  path: string;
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
      .getFileDependencies(repositoryId, path)
      .then((data) => {
        if (cancelled) return;
        onSnapshot(data.snapshot);
        setLoad({ state: 'ready', data });
      })
      .catch((error: unknown) => !cancelled && setLoad({ state: 'error', error }));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, path, attempt, onSnapshot]);

  if (load.state === 'loading') return <LoadingState label="Loading dependencies…" />;
  if (load.state === 'error') {
    return <ExplorerError error={load.error} repositoryId={repositoryId} onRetry={() => setAttempt((value) => value + 1)} />;
  }

  const { data } = load;
  const visible = (edges: FileDependencies['outgoing']['edges']) => (hideTypeOnly ? edges.filter((edge) => !edge.typeOnly) : edges);
  const incoming = visible(data.incoming.edges);
  const outgoing = visible(data.outgoing.edges);
  const hiddenCount = data.incoming.edges.length - incoming.length + (data.outgoing.edges.length - outgoing.length);
  const note = FILE_STATUS_LABELS[data.file.status];

  return (
    <article className="file-dependencies" aria-label={`Dependencies of ${data.file.path}`}>
      {data.snapshot.treeTruncated ? <TruncatedTreeNotice /> : null}

      <header className="dependency-focus">
        <div>
          <h2>{data.file.path}</h2>
          <p className="subtitle">
            Imported by {data.incoming.total} · Imports {data.outgoing.total} · {data.external.total} external ·{' '}
            {data.unresolved.total} unresolved
            {note ? ` · ${note}` : ''}
          </p>
        </div>
        <Link to={links.source(data.file.path)} className="quiet-button">
          <FileCode2 size={13} aria-hidden="true" /> View source
        </Link>
      </header>

      {hiddenCount > 0 ? (
        <p className="explorer-hint">
          {hiddenCount} type-only import{hiddenCount === 1 ? ' is' : 's are'} hidden.
        </p>
      ) : null}

      {incoming.length + outgoing.length > 0 ? (
        <section className="graph-stage file-graph" aria-label={`Dependency graph of ${data.file.path}`}>
          <div className="graph-legend">
            <span className="legend-side incoming">← Imported by {incoming.length}</span>
            <span className="legend-keys">
              <span className="legend-key"><span className="key-line solid" aria-hidden="true" />import</span>
              <span className="legend-key"><span className="key-line dashed" aria-hidden="true" />type-only</span>
              {data.cycle.inCycle ? <span className="legend-key"><span className="key-line cycle" aria-hidden="true" />cycle</span> : null}
            </span>
            <span className="legend-side outgoing">Imports {outgoing.length} →</span>
          </div>
          <NeighborhoodGraph data={data} incoming={incoming} outgoing={outgoing} links={links} />
          <p className="graph-narrow-hint">Widen the window to see the drawing. The lists below show the same relationships.</p>
        </section>
      ) : (
        <p className="explorer-hint">This file has no {hideTypeOnly ? 'runtime ' : ''}dependencies on other files in the repository.</p>
      )}

      <CyclePanel data={data} links={links} />

      <div className="dependency-columns">
        <NeighborList
          title="Imported by"
          direction="incoming"
          edges={incoming}
          total={data.incoming.total}
          complete={data.incoming.complete}
          focusPath={data.file.path}
          links={links}
        />
        <NeighborList
          title="Imports"
          direction="outgoing"
          edges={outgoing}
          total={data.outgoing.total}
          complete={data.outgoing.complete}
          focusPath={data.file.path}
          links={links}
        />
      </div>

      <ReferenceSummary data={data} links={links} />
    </article>
  );
}
