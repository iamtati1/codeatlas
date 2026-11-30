import { ArrowLeft } from 'lucide-react';
import { useCallback, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { Breadcrumbs } from '../components/explorer/Breadcrumbs';
import { DirectoryListing } from '../components/explorer/DirectoryListing';
import { ExplorerLayout } from '../components/explorer/ExplorerLayout';
import { FileView } from '../components/explorer/FileView';
import { SnapshotNotice, useSnapshotTracker } from '../components/explorer/SnapshotNotice';

/** The folder that contains `file`, or the repository root. */
function parentOf(file: string): string {
  const slash = file.lastIndexOf('/');
  return slash === -1 ? '' : file.slice(0, slash);
}

function parseLine(value: string | null): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const line = Number(value);
  return line >= 1 ? line : null;
}

/**
 * `/repositories/:id/code?path=<folder>&file=<file>&line=<n>`
 *
 * Folder listing on the left, the selected file on the right. On narrow
 * screens only one pane shows at a time. All state lives in the URL so
 * every view is linkable.
 */
export function RepositoryCodePage() {
  const { repositoryId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const file = searchParams.get('file') || null;
  const path = searchParams.get('path') ?? (file ? parentOf(file) : '');
  const line = parseLine(searchParams.get('line'));

  const tracker = useSnapshotTracker();
  const [generation, setGeneration] = useState(0);
  const refresh = () => {
    tracker.reset();
    setGeneration((value) => value + 1);
  };

  const base = `/repositories/${repositoryId}/code`;
  const linkTo = useCallback(
    (directory: string, selected?: string, selectedLine?: number) => {
      const params = new URLSearchParams();
      if (directory) params.set('path', directory);
      if (selected) params.set('file', selected);
      if (selectedLine) params.set('line', String(selectedLine));
      const query = params.toString();
      return query ? `${base}?${query}` : base;
    },
    [base]
  );
  const fileLink = useCallback(
    (target: string, targetLine?: number) => linkTo(parentOf(target), target, targetLine),
    [linkTo]
  );

  return (
    <ExplorerLayout repositoryId={repositoryId}>
      {(repository) => (
        <div key={generation}>
          {tracker.changed ? <SnapshotNotice onRefresh={refresh} /> : null}
          <div className={`explorer ${file ? 'has-file' : ''}`}>
            <div className="explorer-pane folder-pane">
              <Breadcrumbs rootLabel={repository.fullName.split('/')[1] ?? repository.fullName} path={path} linkTo={(target) => linkTo(target)} />
              <DirectoryListing
                repositoryId={repositoryId}
                path={path}
                selectedFile={file}
                linkTo={(directory, selected) => linkTo(directory, selected)}
                onSnapshot={tracker.observe}
              />
            </div>
            <div className="explorer-pane file-pane">
              {file ? (
                <>
                  <Link to={linkTo(path)} className="inline-link back-to-folder">
                    <ArrowLeft size={14} aria-hidden="true" /> Back to folder
                  </Link>
                  <FileView repositoryId={repositoryId} path={file} line={line} fileLink={fileLink} onSnapshot={tracker.observe} />
                </>
              ) : (
                <p className="explorer-hint">Select a file to see its source, symbols and imports.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </ExplorerLayout>
  );
}
