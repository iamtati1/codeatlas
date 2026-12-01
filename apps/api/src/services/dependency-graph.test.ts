import { describe, expect, it } from 'vitest';
import { analyzeCycles, compareBytes, stronglyConnectedComponents, type GraphEdge } from './dependency-graph.js';

const edge = (source: string, target: string, typeOnly = false): GraphEdge => ({ source, target, typeOnly });
const sorted = (components: string[][]) => components.map((component) => [...component].sort()).sort((a, b) => a[0]!.localeCompare(b[0]!));

describe('stronglyConnectedComponents', () => {
    it('finds no cycles in a DAG, a disconnected graph, or an empty graph', () => {
        expect(stronglyConnectedComponents([])).toEqual([]);
        expect(stronglyConnectedComponents([edge('a', 'b'), edge('b', 'c'), edge('a', 'c'), edge('x', 'y')])).toEqual([]);
    });

    it('finds two-file and longer cycles, and separate cycles separately', () => {
        const components = stronglyConnectedComponents([
            edge('a', 'b'),
            edge('b', 'a'),
            edge('c', 'd'),
            edge('d', 'e'),
            edge('e', 'c'),
            edge('b', 'c'), // a one-way bridge does not merge the two cycles
        ]);
        expect(sorted(components)).toEqual([['a', 'b'], ['c', 'd', 'e']]);
    });

    it('merges overlapping cycles into one component', () => {
        const components = stronglyConnectedComponents([edge('a', 'b'), edge('b', 'a'), edge('b', 'c'), edge('c', 'b')]);
        expect(sorted(components)).toEqual([['a', 'b', 'c']]);
    });

    it('ignores self-loops and duplicate edges', () => {
        expect(stronglyConnectedComponents([edge('a', 'a'), edge('a', 'b'), edge('a', 'b')])).toEqual([]);
        expect(sorted(stronglyConnectedComponents([edge('a', 'b'), edge('a', 'b'), edge('b', 'a'), edge('b', 'b')]))).toEqual([['a', 'b']]);
    });

    it('handles a 20,000-file chain and ring without overflowing the stack', () => {
        const length = 20_000;
        const chain = Array.from({ length: length - 1 }, (_, index) => edge(`f${index}`, `f${index + 1}`));
        expect(stronglyConnectedComponents(chain)).toEqual([]);

        const ring = [...chain, edge(`f${length - 1}`, 'f0')];
        const components = stronglyConnectedComponents(ring);
        expect(components).toHaveLength(1);
        expect(components[0]).toHaveLength(length);
    });
});

describe('analyzeCycles', () => {
    it('orders cycles largest first, then by path, with members in byte order', () => {
        const { cycles, cycleOf } = analyzeCycles([
            edge('z/b.ts', 'z/a.ts'),
            edge('z/a.ts', 'z/b.ts'),
            edge('m/1.ts', 'm/2.ts'),
            edge('m/2.ts', 'm/3.ts'),
            edge('m/3.ts', 'm/1.ts'),
            edge('B.ts', 'a.ts'),
            edge('a.ts', 'B.ts'),
        ]);

        expect(cycles.map((cycle) => cycle.paths)).toEqual([
            ['m/1.ts', 'm/2.ts', 'm/3.ts'],
            ['B.ts', 'a.ts'], // uppercase sorts before lowercase in byte order
            ['z/a.ts', 'z/b.ts'],
        ]);
        expect(cycles.map((cycle) => cycle.id)).toEqual([1, 2, 3]);
        expect(cycleOf.get('z/b.ts')).toBe(3);
        expect(cycleOf.has('nowhere.ts')).toBe(false);
    });

    it('flags cycles that exist only through type-only imports', () => {
        const { cycles } = analyzeCycles([
            // a <-> b only because b imports a type from a
            edge('a.ts', 'b.ts'),
            edge('b.ts', 'a.ts', true),
            // c <-> d at runtime, plus a type-only edge that widens the cycle to e
            edge('c.ts', 'd.ts'),
            edge('d.ts', 'c.ts'),
            edge('d.ts', 'e.ts'),
            edge('e.ts', 'c.ts', true),
        ]);

        const byFirst = new Map(cycles.map((cycle) => [cycle.paths[0], cycle]));
        expect(byFirst.get('a.ts')).toMatchObject({ paths: ['a.ts', 'b.ts'], typeOnlyDependent: true });
        expect(byFirst.get('c.ts')).toMatchObject({ paths: ['c.ts', 'd.ts', 'e.ts'], typeOnlyDependent: false });
    });
});

describe('compareBytes', () => {
    it('matches PostgreSQL COLLATE "C" (UTF-8 byte order), not UTF-16 order', () => {
        // U+FF5E (3 UTF-8 bytes, EF BD 9E) sorts before U+1F600 (4 bytes, F0 ...) in
        // byte order, but after it in UTF-16 code-unit order (FF5E > D83D).
        expect(compareBytes('～', '\u{1F600}')).toBeLessThan(0);
        expect('～' < '\u{1F600}').toBe(false);
        expect(compareBytes('a', 'a')).toBe(0);
    });
});
