import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../api/client';
import type { Snapshot } from '../../api/types';
import { EmptyState, LoadingState } from '../states';
import { ExplorerError } from './ExplorerError';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; content: string };

const UNAVAILABLE: Record<string, string> = {
  binary: 'Binary files are not displayed.',
  oversized: 'This file is larger than the 1 MB ingestion limit, so its content was not stored.',
  not_in_snapshot: 'This file is not part of the current snapshot (the last GitHub tree was truncated).',
};

/**
 * Source text with line numbers. Repository content is untrusted: it is
 * only ever rendered as React text (never as HTML), so markup in a file is
 * displayed literally.
 */
export function SourceView({
  repositoryId,
  path,
  highlightLine,
  onSnapshot,
}: {
  repositoryId: string;
  path: string;
  highlightLine: number | null;
  onSnapshot: (snapshot: Snapshot) => void;
}) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const highlightRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let cancelled = false;
    setLoad({ state: 'loading' });
    api
      .getFileContent(repositoryId, path)
      .then((result) => {
        if (!cancelled) {
          onSnapshot(result.snapshot);
          setLoad({ state: 'ready', content: result.content });
        }
      })
      .catch((error: unknown) => !cancelled && setLoad({ state: 'error', error }));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, path, onSnapshot]);

  useEffect(() => {
    highlightRef.current?.scrollIntoView?.({ block: 'center' });
  }, [load, highlightLine]);

  if (load.state === 'loading') return <LoadingState label="Loading source…" />;

  if (load.state === 'error') {
    const reason = load.error instanceof ApiError && load.error.code === 'content_unavailable'
      ? (load.error.details as { reason?: string } | undefined)?.reason
      : undefined;
    return reason && UNAVAILABLE[reason] ? <EmptyState title="No source to show">{UNAVAILABLE[reason]}</EmptyState> : <ExplorerError error={load.error} repositoryId={repositoryId} />;
  }

  if (load.content === '') return <EmptyState title="This file is empty" />;

  const lines = load.content.split('\n');

  return (
    <pre className="source-view" aria-label={`Source of ${path}`}>
      <code>
        {lines.map((line, index) => {
          const number = index + 1;
          const highlighted = number === highlightLine;
          return (
            <span key={number} className={`source-line ${highlighted ? 'highlighted' : ''}`} ref={highlighted ? highlightRef : undefined}>
              <span className="line-number" aria-hidden="true">{number}</span>
              <span className="line-text">{line}</span>
              {'\n'}
            </span>
          );
        })}
      </code>
    </pre>
  );
}
