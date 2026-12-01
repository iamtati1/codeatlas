import { describe, expect, it } from 'vitest';
import { middleTruncate, NEIGHBORHOOD, neighborhoodLayout } from './graph-layout';

describe('middleTruncate', () => {
  it('keeps short text and elides the middle of long paths', () => {
    expect(middleTruncate('src/a.ts', 20)).toBe('src/a.ts');
    const shortened = middleTruncate('packages/very/deep/nested/folder/component.tsx', 24);
    expect(shortened).toHaveLength(24);
    expect(shortened.endsWith('component.tsx')).toBe(true);
    expect(shortened).toContain('…');
  });
});

describe('neighborhoodLayout', () => {
  it('centers the file and caps each column', () => {
    const layout = neighborhoodLayout(30, 2);
    expect(layout.incoming).toHaveLength(NEIGHBORHOOD.maxRows);
    expect(layout.hiddenIncoming).toBe(5);
    expect(layout.outgoing).toHaveLength(2);
    expect(layout.outgoing[0]!.x).toBe(NEIGHBORHOOD.width - NEIGHBORHOOD.nodeWidth);
    expect(layout.center.y).toBeCloseTo((layout.height - NEIGHBORHOOD.rowHeight) / 2);
  });

  it('has a sensible size for a file with no neighbors', () => {
    const layout = neighborhoodLayout(0, 0);
    expect(layout.incoming).toEqual([]);
    expect(layout.height).toBeGreaterThan(0);
  });
});
