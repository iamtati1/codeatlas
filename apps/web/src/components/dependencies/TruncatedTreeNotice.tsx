import { AlertTriangle } from 'lucide-react';

/** Shown when GitHub truncated the analyzed tree, so the graph may be missing files. */
export function TruncatedTreeNotice() {
  return (
    <div className="notice compact" role="note">
      <AlertTriangle size={14} aria-hidden="true" />
      <p>
        GitHub returned an incomplete file list for this repository, so some files and their dependencies may be
        missing. Files kept from an earlier analysis are marked “not in snapshot”.
      </p>
    </div>
  );
}
