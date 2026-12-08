import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { FileDetail, Snapshot } from '../../api/types';
import { formatBytes } from '../../lib/format';
import { EmptyState, LoadingState } from '../states';
import { ExplorerError } from './ExplorerError';
import { SourceView } from './SourceView';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; detail: FileDetail };
type Section = 'source' | 'symbols' | 'imports';

interface FileViewProps {
  repositoryId: string;
  path: string;
  line: number | null;
  /** Explorer URL for a file (and optional line). */
  fileLink: (path: string, line?: number) => string;
  onSnapshot: (snapshot: Snapshot) => void;
}

/** Metadata, analysis outcome, and Source / Symbols / Imports for one file. */
export function FileView({ repositoryId, path, line, fileLink, onSnapshot }: FileViewProps) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [section, setSection] = useState<Section>('source');

  useEffect(() => {
    let cancelled = false;
    setLoad({ state: 'loading' });
    api
      .getFile(repositoryId, path)
      .then((detail) => {
        if (!cancelled) {
          onSnapshot(detail.snapshot);
          setLoad({ state: 'ready', detail });
        }
      })
      .catch((error: unknown) => !cancelled && setLoad({ state: 'error', error }));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, path, onSnapshot]);

  useEffect(() => {
    if (line !== null) setSection('source');
  }, [line]);

  if (load.state === 'loading') return <LoadingState label="Loading file…" />;
  if (load.state === 'error') return <ExplorerError error={load.error} repositoryId={repositoryId} />;

  const { file, analysis, symbols, moduleReferences, dependencies } = load.detail;

  return (
    <article className="file-view" aria-label={file.path}>
      <header className="file-header">
        <h2>{file.path}</h2>
        <dl className="file-meta">
          <div><dt>Language</dt><dd>{file.language ?? '—'}</dd></div>
          <div><dt>Size</dt><dd>{formatBytes(file.sizeBytes)}</dd></div>
          <div><dt>Analysis</dt><dd>{analysis ? analysisLabel(analysis.status, analysis.skipReason) : file.status.replaceAll('_', ' ')}</dd></div>
          <div><dt>Imports</dt><dd>{dependencies.outgoing} internal, {dependencies.external} external, {dependencies.unresolved} unresolved</dd></div>
          <div><dt>Imported by</dt><dd>{dependencies.incoming} file{dependencies.incoming === 1 ? '' : 's'}</dd></div>
        </dl>
        <Link to={`/repositories/${repositoryId}/dependencies?${new URLSearchParams({ file: file.path }).toString()}`} className="inline-link dependencies-link">
          View dependency graph
        </Link>
        {analysis?.errorMessage ? <p className="status-error">{analysis.errorMessage}</p> : null}
      </header>

      <div className="file-sections" role="tablist" aria-label="File sections">
        {(['source', 'symbols', 'imports'] as const).map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={section === name}
            className={`tab ${section === name ? 'active' : ''}`}
            onClick={() => setSection(name)}
          >
            {name === 'source' ? 'Source' : name === 'symbols' ? `Symbols (${symbols.length})` : `Imports (${moduleReferences.length})`}
          </button>
        ))}
      </div>

      {section === 'source' ? (
        <SourceView repositoryId={repositoryId} path={file.path} highlightLine={line} onSnapshot={onSnapshot} />
      ) : null}

      {section === 'symbols' ? (
        symbols.length === 0 ? (
          <EmptyState title="No symbols in this file" />
        ) : (
          <ul className="symbol-list">
            {symbols.map((symbol) => (
              <li key={`${symbol.qualifiedName}:${symbol.startLine}:${symbol.startColumn}`}>
                <Link to={fileLink(file.path, symbol.startLine)}>
                  <span className={`kind kind-${symbol.kind}`}>{symbol.kind}</span>
                  <code>{symbol.qualifiedName}</code>
                  <span className="entry-meta">line {symbol.startLine}{symbol.exportType !== 'none' ? ` · ${symbol.exportType} export` : ''}</span>
                </Link>
                {symbol.signature ? <code className="signature">{symbol.signature}</code> : null}
              </li>
            ))}
          </ul>
        )
      ) : null}

      {section === 'imports' ? (
        moduleReferences.length === 0 ? (
          <EmptyState title="No imports or exports in this file" />
        ) : (
          <ul className="reference-list">
            {moduleReferences.map((reference) => (
              <li key={reference.ordinal}>
                <span className="kind">{reference.kind.replaceAll('_', ' ')}</span>
                <code>{reference.specifier ?? '(local)'}</code>
                {reference.resolution === 'resolved' && reference.resolvedPath ? (
                  <Link to={fileLink(reference.resolvedPath)}>{reference.resolvedPath}</Link>
                ) : reference.resolution ? (
                  <span className={`badge ${reference.resolution}`}>{reference.resolution}</span>
                ) : null}
                <Link to={fileLink(file.path, reference.startLine)} className="entry-meta">line {reference.startLine}</Link>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </article>
  );
}

function analysisLabel(status: string, skipReason: string | null): string {
  if (status === 'skipped') return `skipped (${(skipReason ?? 'unknown').replaceAll('_', ' ')})`;
  return status.replaceAll('_', ' ');
}
