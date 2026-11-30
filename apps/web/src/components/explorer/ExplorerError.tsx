import { Link } from 'react-router';
import { ApiError } from '../../api/client';
import { EmptyState, ErrorState } from '../states';

/** True when the API says this repository has no successful analysis yet. */
export function isNotAnalyzed(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'not_analyzed';
}

export function isSnapshotChanged(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'snapshot_changed';
}

/** Explorer-specific wording for the errors the read API returns. */
export function ExplorerError({ error, repositoryId, onRetry }: { error: unknown; repositoryId: string; onRetry?: () => void }) {
  if (isNotAnalyzed(error)) {
    return (
      <EmptyState title="Not analyzed yet">
        This repository has no successful analysis to explore.{' '}
        <Link to={`/repositories/${repositoryId}`} className="inline-link">Go to the overview</Link> to ingest it.
      </EmptyState>
    );
  }
  if (error instanceof ApiError && (error.code === 'path_not_found' || error.code === 'file_not_found')) {
    return <EmptyState title={error.code === 'path_not_found' ? 'Folder not found' : 'File not found'}>It is not in the latest analyzed snapshot.</EmptyState>;
  }
  if (error instanceof ApiError && error.code === 'invalid_request') {
    return <EmptyState title="That path is not valid">{error.message}</EmptyState>;
  }
  return <ErrorState error={error} onRetry={onRetry} />;
}
