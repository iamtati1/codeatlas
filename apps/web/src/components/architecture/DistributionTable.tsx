import type { ReactNode } from 'react';
import { formatPercent, percentOf } from '../../lib/percent';

export interface DistributionRow {
  key: string;
  label: ReactNode;
  count: number;
  /** Extra cells after the count and share (already formatted). */
  extra?: ReactNode[];
  muted?: boolean;
}

/**
 * A table of counts with a share column and a CSS bar. The numbers are the
 * accessible content; the bar is decorative. Shares use `denominator`, which
 * the caption names, and show "—" when it is zero.
 */
export function DistributionTable({
  caption,
  labelHeader,
  countHeader,
  shareHeader,
  denominator,
  rows,
  extraHeaders = [],
}: {
  caption: string;
  labelHeader: string;
  countHeader: string;
  shareHeader: string;
  denominator: number;
  rows: DistributionRow[];
  extraHeaders?: string[];
}) {
  return (
    <div className="distribution">
      {/* Shown outside the scroll box so it never scrolls out of view; the caption names the table for assistive tech. */}
      <p className="distribution-caption" aria-hidden="true">{caption}</p>
      <div className="table-scroll">
        <table className="distribution-table">
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">{labelHeader}</th>
              <th scope="col" className="numeric">{countHeader}</th>
              <th scope="col" className="numeric">{shareHeader}</th>
              {extraHeaders.map((header) => (
                <th key={header} scope="col" className="numeric">{header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const share = percentOf(row.count, denominator);
              return (
                <tr key={row.key} className={row.muted ? 'muted' : undefined}>
                  <th scope="row">
                    <span className="distribution-label">{row.label}</span>
                    <span className="distribution-bar" aria-hidden="true">
                      <span style={{ width: `${share === null ? 0 : Math.max(share, row.count > 0 ? 1 : 0)}%` }} />
                    </span>
                  </th>
                  <td className="numeric">{row.count}</td>
                  <td className="numeric">{formatPercent(share)}</td>
                  {(row.extra ?? []).map((cell, index) => (
                    <td key={extraHeaders[index] ?? index} className="numeric">{cell}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
