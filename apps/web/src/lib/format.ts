import type { RunSummary } from '../api/types';

export function formatDateTime(value: string | null): string {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function runLabel(run: RunSummary | null): string {
  if (!run) {
    return 'No runs';
  }
  return run.status.charAt(0).toUpperCase() + run.status.slice(1);
}
