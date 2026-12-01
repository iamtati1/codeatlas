import { describe, expect, it } from 'vitest';
import { layeredLayout } from './layered-layout';

describe('layeredLayout', () => {
  const node = (path: string, cycleId: number | null = null) => ({ path, cycleId });

  it('puts importers left of what they import, using the longest path', () => {
    const { positions, layerCount } = layeredLayout(
      [node('app.ts'), node('lib.ts'), node('util.ts')],
      [
        { source: 'app.ts', target: 'lib.ts' },
        { source: 'lib.ts', target: 'util.ts' },
        { source: 'app.ts', target: 'util.ts' },
      ]
    );
    expect(layerCount).toBe(3);
    expect(positions.get('app.ts')!.x).toBeLessThan(positions.get('lib.ts')!.x);
    expect(positions.get('lib.ts')!.x).toBeLessThan(positions.get('util.ts')!.x);
  });

  it('keeps cycle members in one layer and terminates on cycles', () => {
    const { positions } = layeredLayout(
      [node('main.ts'), node('a.ts', 1), node('b.ts', 1), node('leaf.ts')],
      [
        { source: 'main.ts', target: 'a.ts' },
        { source: 'a.ts', target: 'b.ts' },
        { source: 'b.ts', target: 'a.ts' },
        { source: 'b.ts', target: 'leaf.ts' },
      ]
    );
    expect(positions.get('a.ts')!.x).toBe(positions.get('b.ts')!.x);
    expect(positions.get('a.ts')!.y).not.toBe(positions.get('b.ts')!.y);
    expect(positions.get('leaf.ts')!.x).toBeGreaterThan(positions.get('a.ts')!.x);
  });

  it('lays out disconnected parts side by side in the first layer', () => {
    const { positions } = layeredLayout([node('x.ts'), node('y.ts'), node('p.ts'), node('q.ts')], [
      { source: 'x.ts', target: 'y.ts' },
      { source: 'p.ts', target: 'q.ts' },
    ]);
    expect(positions.get('p.ts')!.x).toBe(positions.get('x.ts')!.x);
    expect(positions.get('q.ts')!.x).toBe(positions.get('y.ts')!.x);
  });
});
