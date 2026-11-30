import { Link } from 'react-router';

/** `repo / src / lib` links for a directory path; the last segment is current. */
export function Breadcrumbs({ rootLabel, path, linkTo }: { rootLabel: string; path: string; linkTo: (path: string) => string }) {
  const segments = path ? path.split('/') : [];

  return (
    <nav className="explorer-breadcrumbs" aria-label="Folder">
      {segments.length === 0 ? (
        <span aria-current="page">{rootLabel}</span>
      ) : (
        <Link to={linkTo('')}>{rootLabel}</Link>
      )}
      {segments.map((segment, index) => {
        const target = segments.slice(0, index + 1).join('/');
        const current = index === segments.length - 1;
        return (
          <span key={target}>
            <span className="separator" aria-hidden="true">/</span>
            {current ? <span aria-current="page">{segment}</span> : <Link to={linkTo(target)}>{segment}</Link>}
          </span>
        );
      })}
    </nav>
  );
}
