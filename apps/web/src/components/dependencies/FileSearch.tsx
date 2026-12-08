import { Search } from 'lucide-react';
import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import type { DependencyLinks } from './links';

export interface SearchableFile {
  path: string;
  incoming: number;
  outgoing: number;
}

const MAX_RESULTS = 8;

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * Files whose path contains every word of the query (case-insensitive),
 * best first: a file name that starts with the query, then a file name that
 * contains it, then anywhere in the path; ties go to more connected files.
 */
export function matchFiles(files: readonly SearchableFile[], query: string, limit = MAX_RESULTS): SearchableFile[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const first = words[0]!;
  const rank = (file: SearchableFile) => {
    const name = baseName(file.path).toLowerCase();
    return name.startsWith(first) ? 0 : name.includes(first) ? 1 : 2;
  };
  return files
    .filter((file) => {
      const path = file.path.toLowerCase();
      return words.every((word) => path.includes(word));
    })
    .map((file) => ({ file, rank: rank(file) }))
    .sort(
      (left, right) =>
        left.rank - right.rank ||
        right.file.incoming + right.file.outgoing - (left.file.incoming + left.file.outgoing) ||
        (left.file.path < right.file.path ? -1 : 1)
    )
    .slice(0, limit)
    .map(({ file }) => file);
}

/**
 * Finds a file in the dependency graph and opens its graph. Searches the
 * files the overview already loaded, so it needs no extra request.
 */
export function FileSearch({
  files,
  state,
  links,
}: {
  /** Connected files to search; `null` while loading or unavailable. */
  files: readonly SearchableFile[] | null;
  state: 'loading' | 'ready' | 'unavailable';
  links: DependencyLinks;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const resultsId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const results = useMemo(() => (files ? matchFiles(files, query) : []), [files, query]);
  const showResults = query.trim().length > 0 && state === 'ready';

  function open(path: string) {
    setQuery('');
    navigate(links.focus(path));
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && results[0]) {
      event.preventDefault();
      open(results[0].path);
    } else if (event.key === 'ArrowDown' && results.length > 0) {
      event.preventDefault();
      listRef.current?.querySelector('a')?.focus();
    } else if (event.key === 'Escape') {
      setQuery('');
    }
  }

  const placeholder =
    state === 'ready' && files
      ? `Find a file to graph (${files.length} connected file${files.length === 1 ? '' : 's'})…`
      : state === 'loading'
        ? 'Loading files…'
        : 'File search is unavailable';

  return (
    <div className="file-search">
      <label className="search-field">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          aria-label="Find a file in the dependency graph"
          placeholder={placeholder}
          value={query}
          disabled={state !== 'ready'}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          aria-controls={showResults ? resultsId : undefined}
          aria-describedby={showResults ? `${resultsId}-status` : undefined}
          autoComplete="off"
        />
      </label>
      {showResults ? (
        <div className="file-search-results">
          <p id={`${resultsId}-status`} className="file-search-status" role="status">
            {results.length === 0 ? `No connected file matches “${query.trim()}”.` : `Press Enter to open ${results[0]!.path}`}
          </p>
          {results.length > 0 ? (
            <ul id={resultsId} ref={listRef} aria-label="Matching files">
              {results.map((file) => (
                <li key={file.path}>
                  <Link to={links.focus(file.path)} onClick={() => setQuery('')} onKeyDown={(event) => event.key === 'Escape' && setQuery('')}>
                    <span className="file-search-path">{file.path}</span>
                    <span className="entry-meta">
                      imported by {file.incoming} · imports {file.outgoing}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
