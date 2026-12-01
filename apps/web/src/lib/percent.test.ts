import { describe, expect, it } from 'vitest';
import { formatPercent, languageLabel, percentOf } from './percent';

describe('percentOf / formatPercent', () => {
  it('returns no percentage for an empty denominator instead of dividing by zero', () => {
    expect(percentOf(0, 0)).toBeNull();
    expect(percentOf(3, 0)).toBeNull();
    expect(formatPercent(percentOf(0, 0))).toBe('—');
  });

  it('rounds, and shows tiny non-zero shares as <1%', () => {
    expect(formatPercent(percentOf(1, 3))).toBe('33%');
    expect(formatPercent(percentOf(1, 1000))).toBe('<1%');
    expect(formatPercent(percentOf(0, 10))).toBe('0%');
    expect(formatPercent(percentOf(10, 10))).toBe('100%');
  });
});

describe('languageLabel', () => {
  it('names the analyzer languages and keeps unrecognized files separate', () => {
    expect(languageLabel('typescript')).toBe('TypeScript');
    expect(languageLabel('tsx')).toBe('TypeScript (TSX)');
    expect(languageLabel('javascript')).toBe('JavaScript');
    expect(languageLabel(null)).toBe('Not recognized');
  });
});
