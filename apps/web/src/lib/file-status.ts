/** Short labels for file statuses that are not a normal, analyzed file. */
export const FILE_STATUS_LABELS: Partial<Record<string, string>> = {
  binary: 'binary',
  empty: 'empty',
  oversized: 'too large',
  skipped: 'not analyzed',
  failed: 'analysis failed',
  timed_out: 'analysis timed out',
  not_in_snapshot: 'not in snapshot',
};
