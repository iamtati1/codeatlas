import { CheckCircle2, CircleDashed, Loader2, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { IngestionJob } from '../api/types';
import { errorMessage } from './states';

const PHASE_LABELS: Record<string, string> = {
  starting: 'Starting',
  fetching_repository: 'Fetching repository from GitHub',
  run_created: 'Preparing analysis',
  processing_files: 'Downloading and analyzing files',
  persisting: 'Saving results',
  resolving_dependencies: 'Resolving dependencies',
};

export const isActive = (job: IngestionJob) => job.status === 'queued' || job.status === 'running';

/** What the job is doing, without inventing percentages. */
export function describeJob(job: IngestionJob): string {
  if (job.status === 'queued') {
    return 'Queued';
  }
  if (job.status === 'succeeded') {
    return 'Ingestion complete';
  }
  if (job.status === 'failed') {
    return 'Ingestion failed';
  }

  const phase = PHASE_LABELS[job.phase ?? ''] ?? 'Running';
  const { processed, total, downloaded } = job.progress;

  if (job.phase === 'processing_files' && typeof processed === 'number' && typeof total === 'number') {
    return `${phase}: ${processed} of ${total} files examined${typeof downloaded === 'number' ? `, ${downloaded} downloaded` : ''}`;
  }

  return phase;
}

interface IngestionStatusProps {
  job: IngestionJob;
  /** Called once when a job that was queued or running reaches `succeeded` or `failed`. */
  onFinished?: (job: IngestionJob) => void;
  pollIntervalMs?: number;
}

/** Shows a job and polls it until it finishes. */
export function IngestionStatus({ job: initialJob, onFinished, pollIntervalMs = 2_000 }: IngestionStatusProps) {
  const [job, setJob] = useState(initialJob);
  const [pollError, setPollError] = useState<unknown>(null);
  // Only report jobs that finish while shown, not ones that had already finished.
  const finishedRef = useRef(!isActive(initialJob));
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  useEffect(() => {
    setJob(initialJob);
  }, [initialJob]);

  useEffect(() => {
    if (!isActive(job)) {
      if (!finishedRef.current) {
        finishedRef.current = true;
        onFinishedRef.current?.(job);
      }
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .getIngestion(job.id)
        .then(({ job: next }) => {
          if (!cancelled) {
            setPollError(null);
            setJob(next);
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            // Keep polling; the next attempt may succeed.
            setPollError(error);
            setJob((current) => ({ ...current }));
          }
        });
    }, pollIntervalMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [job, pollIntervalMs]);

  const Icon =
    job.status === 'succeeded' ? CheckCircle2 : job.status === 'failed' ? XCircle : job.status === 'queued' ? CircleDashed : Loader2;

  return (
    <div className={`ingestion-status ${job.status}`} role="status" aria-live="polite">
      <Icon size={17} className={job.status === 'running' ? 'spin' : undefined} aria-hidden="true" />
      <div>
        <strong>
          {job.owner}/{job.repo}
        </strong>
        <span>{describeJob(job)}</span>
        {job.status === 'failed' && job.errorSummary ? <p className="status-error">{job.errorSummary}</p> : null}
        {pollError ? <p className="status-error">Could not refresh status: {errorMessage(pollError)}</p> : null}
      </div>
    </div>
  );
}
