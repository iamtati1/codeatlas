import { ArrowLeftRight, FileCode2, RefreshCcw } from 'lucide-react';
import { Link } from 'react-router';
import type { FileDependencies, NeighborEdge } from '../../api/types';
import { FILE_STATUS_LABELS } from '../../lib/file-status';
import type { DependencyLinks } from './links';

/** Line links, capped so a heavily repeated import stays one line long. */
function Lines({ path, lines, links }: { path: string; lines: number[]; links: DependencyLinks }) {
  const shown = lines.slice(0, 8);
  return (
    <span className="entry-meta">
      line{lines.length === 1 ? '' : 's'}{' '}
      {shown.map((line, index) => (
        <span key={line}>
          {index > 0 ? ', ' : ''}
          <Link to={links.source(path, line)}>{line}</Link>
        </span>
      ))}
      {lines.length > shown.length ? ` +${lines.length - shown.length}` : ''}
    </span>
  );
}

/**
 * One direction of a file's dependencies as a list: the accessible
 * equivalent of one side of the graph. `linesIn` is the file whose lines
 * the import statements are on (the focused file for imports, the other
 * file for importers).
 */
export function NeighborList({
  title,
  direction,
  edges,
  total,
  complete,
  focusPath,
  links,
}: {
  title: string;
  direction: 'incoming' | 'outgoing';
  edges: NeighborEdge[];
  total: number;
  complete: boolean;
  focusPath: string;
  links: DependencyLinks;
}) {
  const headingId = `deps-${direction}`;

  return (
    <section className="dependency-section" aria-labelledby={headingId}>
      <h3 id={headingId}>
        {title} <span className="count">{total}</span>
      </h3>
      {edges.length === 0 ? (
        <p className="explorer-hint">{direction === 'incoming' ? 'No files in this repository import it.' : 'It imports no files in this repository.'}</p>
      ) : (
        <ul className="dependency-list">
          {edges.map((edge) => {
            const note = FILE_STATUS_LABELS[edge.status];
            return (
              <li key={edge.path}>
                <div className="dependency-row">
                  <Link to={links.focus(edge.path)} className="dependency-path" title={`Focus on ${edge.path}`}>
                    {edge.path}
                  </Link>
                  <Link to={links.source(edge.path)} className="icon-link" aria-label={`View source of ${edge.path}`}>
                    <FileCode2 size={13} aria-hidden="true" />
                  </Link>
                </div>
                <div className="dependency-tags">
                  {edge.typeOnly ? <span className="tag type-only">type only</span> : null}
                  {edge.mutual ? (
                    <span className="tag">
                      <ArrowLeftRight size={11} aria-hidden="true" /> mutual
                    </span>
                  ) : null}
                  {edge.inCycle ? (
                    <span className="tag cycle">
                      <RefreshCcw size={11} aria-hidden="true" /> in cycle
                    </span>
                  ) : null}
                  {note ? <span className="tag muted">{note}</span> : null}
                  <span className="entry-meta">
                    {edge.referenceCount} reference{edge.referenceCount === 1 ? '' : 's'}
                  </span>
                  <Lines path={direction === 'outgoing' ? focusPath : edge.path} lines={edge.lines} links={links} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {!complete ? (
        <p className="explorer-hint">
          Showing the first {edges.length} of {total}, in path order.
        </p>
      ) : null}
    </section>
  );
}

/** External packages, unresolved imports, and self-imports of the focused file. */
export function ReferenceSummary({ data, links }: { data: FileDependencies; links: DependencyLinks }) {
  const path = data.file.path;
  const { external, unresolved, selfReferences } = data;

  if (external.total === 0 && unresolved.total === 0 && selfReferences.length === 0) return null;

  return (
    <div className="reference-summary">
      {external.total > 0 ? (
        <section className="dependency-section" aria-labelledby="deps-external">
          <h3 id="deps-external">
            External packages <span className="count">{external.total}</span>
          </h3>
          <ul className="dependency-list compact">
            {external.specifiers.map((entry) => (
              <li key={entry.specifier}>
                <code>{entry.specifier}</code>
                <span className="entry-meta">
                  {entry.count} reference{entry.count === 1 ? '' : 's'}
                </span>
                <Lines path={path} lines={entry.lines} links={links} />
              </li>
            ))}
          </ul>
          {!external.complete ? <p className="explorer-hint">Showing the first {external.specifiers.length}.</p> : null}
        </section>
      ) : null}

      {unresolved.total > 0 ? (
        <section className="dependency-section" aria-labelledby="deps-unresolved">
          <h3 id="deps-unresolved">
            Unresolved imports <span className="count">{unresolved.total}</span>
          </h3>
          <ul className="dependency-list compact">
            {unresolved.references.map((entry) => (
              <li key={`${entry.specifier}:${entry.kind}:${entry.typeOnly}`}>
                <code>{entry.specifier}</code>
                {entry.typeOnly ? <span className="tag type-only">type only</span> : null}
                <Lines path={path} lines={entry.lines} links={links} />
              </li>
            ))}
          </ul>
          {!unresolved.complete ? <p className="explorer-hint">Showing the first {unresolved.references.length}.</p> : null}
        </section>
      ) : null}

      {selfReferences.length > 0 ? (
        <section className="dependency-section" aria-labelledby="deps-self">
          <h3 id="deps-self">Imports itself</h3>
          <ul className="dependency-list compact">
            {selfReferences.map((entry) => (
              <li key={`${entry.specifier}:${entry.kind}`}>
                <code>{entry.specifier}</code>
                <Lines path={path} lines={entry.lines} links={links} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** The focused file's cycle, if it is in one. */
export function CyclePanel({ data, links }: { data: FileDependencies; links: DependencyLinks }) {
  const { cycle } = data;

  if (!cycle.computed) {
    return (
      <p className="notice compact" role="note">
        Cycles were not computed: this repository has too many dependencies to check on every request.
      </p>
    );
  }
  if (!cycle.inCycle) return null;

  return (
    <section className="dependency-section cycle-panel" aria-labelledby="deps-cycle">
      <h3 id="deps-cycle">
        <RefreshCcw size={14} aria-hidden="true" /> In a cycle of {cycle.size} files
      </h3>
      <p className="explorer-hint">
        {cycle.typeOnlyDependent
          ? 'This cycle exists only through type-only imports, so it does not affect how the code runs.'
          : 'These files depend on each other, directly or through each other.'}
      </p>
      <ul className="dependency-list compact">
        {cycle.paths.map((member) => (
          <li key={member}>
            {member === data.file.path ? (
              <span aria-current="true">{member}</span>
            ) : (
              <Link to={links.focus(member)}>{member}</Link>
            )}
          </li>
        ))}
      </ul>
      {!cycle.complete ? <p className="explorer-hint">Showing {cycle.paths.length} of {cycle.size} files.</p> : null}
    </section>
  );
}
