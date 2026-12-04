import { AlertTriangle, Inbox, Loader2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { API_URL, ApiError } from '../api/client';

export function LoadingState({ label }: { label: string }) {
  return (
    <div className="state" role="status" aria-live="polite">
      <Loader2 size={18} className="spin" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="state empty">
      <Inbox size={20} aria-hidden="true" />
      <strong>{title}</strong>
      {children ? <div className="state-body">{children}</div> : null}
    </div>
  );
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'network_error') {
      return `Could not reach the CodeAtlas API at ${API_URL}. Check that it is running (npm run dev).`;
    }
    if (error.code === 'unauthenticated') {
      return 'The API has no user identity configured. See "Development identity" in docs/INGESTION.md.';
    }
    return error.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="state error" role="alert">
      <AlertTriangle size={20} aria-hidden="true" />
      <strong>{errorMessage(error)}</strong>
      {onRetry ? (
        <button type="button" className="quiet-button" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}
