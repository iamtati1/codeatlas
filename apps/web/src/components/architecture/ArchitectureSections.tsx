import { CheckCircle2, RefreshCcw } from 'lucide-react';
import { Link } from 'react-router';
import type { ArchitectureOverview, RankedFiles } from '../../api/types';
import { formatPercent, languageLabel, percentOf } from '../../lib/percent';
import { DistributionTable } from './DistributionTable';

type Overview = ArchitectureOverview;

const SYMBOL_KIND_LABELS: Record<string, string> = {
  function: 'Functions',
  class: 'Classes',
  interface: 'Interfaces',
  type: 'Type aliases',
  variable: 'Variables',
  method: 'Methods',
  enum: 'Enums',
  module: 'Modules',
  unknown: 'Other',
};

const STATUS_ROWS: { status: keyof Overview['files']['byStatus']; label: string; note?: string }[] = [
  { status: 'analyzed', label: 'Analyzed' },
  { status: 'skipped', label: 'Skipped by the analyzer', note: 'unsupported, generated, minified or whitespace-only' },
  { status: 'failed', label: 'Analysis failed' },
  { status: 'timed_out', label: 'Analysis timed out' },
  { status: 'empty', label: 'Empty (0 bytes)' },
  { status: 'binary', label: 'Binary', note: 'content not stored' },
  { status: 'oversized', label: 'Over the 1 MB limit', note: 'content not stored' },
  { status: 'not_in_snapshot', label: 'Kept from an earlier tree', note: 'no content in this snapshot' },
  { status: 'unanalyzed', label: 'No analysis outcome' },
];

const SKIP_REASON_LABELS: Record<string, string> = {
  unsupported_language: 'language not supported',
  generated_path: 'generated or vendored path',
  empty: 'whitespace only',
  minified: 'minified',
};

/** A number, or "unknown" when the API could not determine it. */
const known = (value: number | null) => (value === null ? 'unknown' : String(value));

export function SummarySection({ data }: { data: Overview }) {
  const { files } = data;
  const unavailable = files.byStatus.binary + files.byStatus.oversized + files.byStatus.not_in_snapshot;
  const problems = files.byStatus.failed + files.byStatus.timed_out;

  return (
    <section className="architecture-section" aria-labelledby="arch-summary">
      <h2 id="arch-summary">Repository summary</h2>
      <div className="stats-grid architecture-stats">
        <div className="stat-card">
          <div className="stat-label">Files in tree</div>
          <div className="stat-value compact">{known(files.inTree)}</div>
          <div className="stat-note">
            {files.stored} stored
            {files.leftoverFromEarlierTree ? ` · ${files.leftoverFromEarlierTree} kept from an earlier tree` : ''}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Analyzed</div>
          <div className="stat-value compact">{files.byStatus.analyzed}</div>
          <div className="stat-note">{formatPercent(percentOf(files.byStatus.analyzed, files.stored))} of stored files</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Skipped by the analyzer</div>
          <div className="stat-value compact">{files.byStatus.skipped}</div>
          <div className="stat-note">{files.skippedByReason.unsupported_language ?? 0} in unsupported languages</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Failed or timed out</div>
          <div className="stat-value compact">{problems}</div>
          <div className="stat-note">{unavailable} other files have no stored content</div>
        </div>
      </div>

      <DistributionTable
        caption="Files by analysis outcome. Share is of all stored files in this snapshot."
        labelHeader="Outcome"
        countHeader="Files"
        shareHeader="Share"
        denominator={files.stored}
        rows={STATUS_ROWS.map(({ status, label, note }) => ({
          key: status,
          label: note ? (
            <>
              {label} <span className="entry-meta">{note}</span>
            </>
          ) : (
            label
          ),
          count: files.byStatus[status],
          muted: files.byStatus[status] === 0,
        }))}
      />

      {files.byStatus.skipped > 0 ? (
        <p className="explorer-hint">
          Skipped:{' '}
          {Object.entries(files.skippedByReason)
            .filter(([, count]) => count > 0)
            .map(([reason, count]) => `${count} ${SKIP_REASON_LABELS[reason] ?? reason.replaceAll('_', ' ')}`)
            .join(' · ')}
          .
        </p>
      ) : null}
    </section>
  );
}

export function LanguageSection({ data }: { data: Overview }) {
  const { languages } = data;
  const unrecognized = languages.entries.find((entry) => entry.language === null);

  return (
    <section className="architecture-section" aria-labelledby="arch-languages">
      <h2 id="arch-languages">Languages</h2>
      {languages.entries.length === 0 ? (
        <p className="explorer-hint">This snapshot has no files.</p>
      ) : (
        <DistributionTable
          caption="Files by language, detected from the file extension. Share is of all stored files; the analyzed share is of all analyzed files."
          labelHeader="Language"
          countHeader="Files"
          shareHeader="Share of files"
          denominator={languages.totalFiles}
          extraHeaders={['Analyzed', 'Share of analyzed', 'Symbols']}
          rows={languages.entries.map((entry) => ({
            key: entry.language ?? '(not recognized)',
            label: languageLabel(entry.language),
            count: entry.files,
            muted: entry.language === null,
            extra: [
              entry.analyzedFiles,
              formatPercent(percentOf(entry.analyzedFiles, languages.analyzedFiles)),
              entry.symbols,
            ],
          }))}
        />
      )}
      {unrecognized ? (
        <p className="explorer-hint">
          “Not recognized” means the analyzer has no language for the file's extension. CodeAtlas currently recognizes only
          JavaScript and TypeScript, so these {unrecognized.files} files (documentation, configuration, styles, other languages)
          reflect analyzer coverage, not what the repository is made of.
        </p>
      ) : null}
    </section>
  );
}

export function SymbolSection({ data, codeLink }: { data: Overview; codeLink: (path: string) => string }) {
  const { symbols } = data;

  return (
    <section className="architecture-section" aria-labelledby="arch-symbols">
      <h2 id="arch-symbols">
        Symbols <span className="count">{symbols.total}</span>
      </h2>
      <div className="architecture-columns">
        <DistributionTable
          caption="Declarations by kind. Methods are counted separately from their classes. Share is of all symbols."
          labelHeader="Kind"
          countHeader="Symbols"
          shareHeader="Share"
          denominator={symbols.total}
          rows={Object.entries(SYMBOL_KIND_LABELS).map(([kind, label]) => ({
            key: kind,
            label,
            count: symbols.byKind[kind] ?? 0,
            muted: (symbols.byKind[kind] ?? 0) === 0,
          }))}
        />
        <div>
          <h3>Files with the most symbols</h3>
          {symbols.topFiles.files.length === 0 ? (
            <p className="explorer-hint">No symbols were found in this snapshot.</p>
          ) : (
            <ol className="ranked-list">
              {symbols.topFiles.files.map((file) => (
                <li key={file.path}>
                  <Link to={codeLink(file.path)}>{file.path}</Link>
                  <span className="entry-meta">{file.symbols}</span>
                </li>
              ))}
            </ol>
          )}
          {!symbols.topFiles.complete ? (
            <p className="explorer-hint">
              Showing {symbols.topFiles.files.length} of {symbols.topFiles.total} files with symbols.
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function RankedList({ title, list, unit, link }: { title: string; list: RankedFiles; unit: string; link: (path: string) => string }) {
  return (
    <div>
      <h3>{title}</h3>
      {list.files.length === 0 ? (
        <p className="explorer-hint">None.</p>
      ) : (
        <ol className="ranked-list">
          {list.files.map((file) => (
            <li key={file.path}>
              <Link to={link(file.path)}>{file.path}</Link>
              <span className="entry-meta">
                {file.count} {unit}
                {file.count === 1 ? '' : 's'}
              </span>
            </li>
          ))}
        </ol>
      )}
      {!list.complete ? <p className="explorer-hint">Showing {list.files.length} of {list.total} files.</p> : null}
    </div>
  );
}

export function DependencySection({
  data,
  dependenciesLink,
}: {
  data: Overview;
  dependenciesLink: (path?: string) => string;
}) {
  const { edges, references, topIncoming, topOutgoing, cycles } = data.dependencies;

  return (
    <section className="architecture-section" aria-labelledby="arch-dependencies">
      <h2 id="arch-dependencies">Dependencies</h2>
      <div className="stats-grid architecture-stats">
        <div className="stat-card">
          <div className="stat-label">Internal file dependencies</div>
          <div className="stat-value compact">{edges.total}</div>
          <div className="stat-note">file-to-file edges · {edges.typeOnly} type-only</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Import statements</div>
          <div className="stat-value compact">{references.resolved + references.unresolved + references.external}</div>
          <div className="stat-note">
            {references.resolved} resolved · {references.unresolved} unresolved · {references.external} external
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">External packages</div>
          <div className="stat-value compact">{references.externalSpecifiers}</div>
          <div className="stat-note">distinct specifiers, as written</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Cycles</div>
          <div className="stat-value compact">{cycles.computed ? cycles.count : 'Not computed'}</div>
          <div className="stat-note">
            {cycles.computed
              ? cycles.count
                ? `largest ${cycles.largest} files · ${cycles.typeOnlyDependent} type-only`
                : 'no files import each other in a loop'
              : `over ${cycles.edgeBudget.toLocaleString()} edges`}
          </div>
        </div>
      </div>
      <div className="architecture-columns">
        <RankedList title="Most imported files" list={topIncoming} unit="importer" link={dependenciesLink} />
        <RankedList title="Files importing the most" list={topOutgoing} unit="import" link={dependenciesLink} />
      </div>
      <p className="explorer-hint">
        Edges count each pair of files once; import statements count every import, re-export and require.{' '}
        {cycles.computed && cycles.count ? (
          <>
            <RefreshCcw size={11} aria-hidden="true" /> {cycles.filesInCycles} files are in cycles.{' '}
          </>
        ) : null}
        <Link to={dependenciesLink()} className="inline-link">
          Open the dependency graph
        </Link>
      </p>
    </section>
  );
}

export function HealthSection({ data, codeLink }: { data: Overview; codeLink: (path: string) => string }) {
  const { health } = data;
  const checks: { key: string; label: string; value: number | null; detail: string }[] = [
    { key: 'failed', label: 'Analysis failed', value: health.failed, detail: 'the parser or analyzer raised an error' },
    { key: 'timedOut', label: 'Analysis timed out', value: health.timedOut, detail: 'parsing took longer than the limit' },
    { key: 'syntaxErrors', label: 'Parsed with syntax errors', value: health.syntaxErrors, detail: 'results may be incomplete' },
    { key: 'symbolLimitHit', label: 'Symbol limit reached', value: health.symbolLimitHit, detail: 'symbols beyond 5,000 per file were not stored' },
    { key: 'unresolved', label: 'Unresolved imports', value: health.unresolvedReferences, detail: 'relative imports that match no file' },
    { key: 'notInSnapshot', label: 'Kept from an earlier tree', value: health.notInSnapshot, detail: 'no content in this snapshot' },
    { key: 'unanalyzed', label: 'No analysis outcome', value: health.unanalyzed, detail: 'stored, but no analyzer result was recorded' },
  ];
  const flagged = checks.filter((check) => check.value !== 0);

  return (
    <section className="architecture-section" aria-labelledby="arch-health">
      <h2 id="arch-health">Analysis health</h2>
      <ul className="health-list">
        <li className={health.treeTruncated ? 'warning' : 'ok'}>
          <strong>{health.treeTruncated ? 'Incomplete snapshot' : 'Complete snapshot'}</strong>
          <span className="entry-meta">
            {health.treeTruncated
              ? `GitHub truncated the file tree; ${known(health.leftoverFromEarlierTree)} files are kept from an earlier tree`
              : 'GitHub returned the whole file tree'}
          </span>
        </li>
        {flagged.map((check) => (
          <li key={check.key} className="warning">
            <strong>
              {check.label}: {known(check.value)}
            </strong>
            <span className="entry-meta">{check.detail}</span>
          </li>
        ))}
      </ul>
      {flagged.length === 0 ? (
        <p className="explorer-hint">
          <CheckCircle2 size={12} aria-hidden="true" /> No failures, time-outs, syntax errors, symbol-limit hits or unresolved imports in
          this snapshot.
        </p>
      ) : null}

      {health.failedFiles.files.length > 0 ? (
        <>
          <h3>Files that failed analysis</h3>
          <ul className="dependency-list compact">
            {health.failedFiles.files.map((file) => (
              <li key={file.path}>
                <Link to={codeLink(file.path)}>{file.path}</Link>
                <span className="tag muted">{file.status === 'timed_out' ? 'timed out' : 'failed'}</span>
                {file.error ? <span className="entry-meta failure-message">{file.error}</span> : null}
              </li>
            ))}
          </ul>
          {!health.failedFiles.complete ? (
            <p className="explorer-hint">
              Showing {health.failedFiles.files.length} of {health.failedFiles.total} files.
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
