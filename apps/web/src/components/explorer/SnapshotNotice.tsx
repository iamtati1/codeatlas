import { RefreshCw } from 'lucide-react';
import { useCallback, useState } from 'react';
import type { Snapshot } from '../../api/types';

/**
 * Tracks the analysis run a page first loaded from. If a later response
 * comes from a different run (the repository was re-analyzed), the page
 * offers a refresh instead of silently mixing two snapshots.
 */
export function useSnapshotTracker() {
  const [state, setState] = useState<{ first: Snapshot | null; changed: boolean }>({ first: null, changed: false });

  const observe = useCallback((snapshot: Snapshot) => {
    setState((current) => {
      if (!current.first) return { first: snapshot, changed: false };
      if (current.first.runId !== snapshot.runId && !current.changed) return { ...current, changed: true };
      return current;
    });
  }, []);

  const reset = useCallback(() => setState({ first: null, changed: false }), []);

  return { snapshot: state.first, changed: state.changed, observe, reset };
}

export function SnapshotNotice({ onRefresh }: { onRefresh: () => void }) {
  return (
    <div className="notice snapshot-notice" role="status">
      <div><strong>A newer analysis of this repository is available.</strong><p>Refresh to see the latest snapshot.</p></div>
      <button type="button" className="quiet-button" onClick={onRefresh}>
        <RefreshCw size={13} aria-hidden="true" /> Refresh
      </button>
    </div>
  );
}
