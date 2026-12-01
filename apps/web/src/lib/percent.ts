/**
 * `part / whole` as a percentage for display. Returns null when the whole is
 * zero, so callers show "—" instead of dividing by zero or implying 0%.
 */
export function percentOf(part: number, whole: number): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return null;
  return (part / whole) * 100;
}

/** "42%", "<1%" for small non-zero shares, "—" when there is no denominator. */
export function formatPercent(value: number | null): string {
  if (value === null) return '—';
  if (value > 0 && value < 1) return '<1%';
  return `${Math.round(value)}%`;
}

/** Display name for an extension-based language, or "Not recognized". */
export function languageLabel(language: string | null): string {
  switch (language) {
    case null:
      return 'Not recognized';
    case 'javascript':
      return 'JavaScript';
    case 'typescript':
      return 'TypeScript';
    case 'tsx':
      return 'TypeScript (TSX)';
    default:
      return language;
  }
}
