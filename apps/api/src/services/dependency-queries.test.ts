import { describe, expect, it } from 'vitest';
import { buildDependencyOverview, buildFileDependencies, DEPENDENCY_LIMITS, type FileDependenciesRaw, type OverviewRaw } from './dependency-queries.js';

const node = (path: string) => ({ path, status: 'analyzed' as const, language: 'typescript' });
const neighbor = (path: string) => ({
    ...node(path),
    referenceCount: 1,
    referenceKinds: ['import'],
    specifiers: [`./${path}`],
    lines: [1],
    typeOnly: false,
    mutual: false,
});

function fileRaw(overrides: Partial<FileDependenciesRaw> = {}): FileDependenciesRaw {
    return {
        file: node('a.ts'),
        outgoing: { total: 1, edges: [neighbor('b.ts')] },
        incoming: { total: 0, edges: [] },
        selfReferences: [],
        unresolved: { total: 0, references: [] },
        external: { total: 0, specifiers: [] },
        cycleEdges: [],
        ...overrides,
    };
}

describe('buildFileDependencies', () => {
    it('reports cycles as not computed when the run is over the edge budget', () => {
        const result = buildFileDependencies(fileRaw({ cycleEdges: null }));
        expect(result.cycle).toEqual({ computed: false, inCycle: false, size: 0, typeOnlyDependent: false, paths: [], complete: true });
        expect(result.outgoing.edges[0]!.inCycle).toBeNull();
    });

    it('marks lists that were cut off at a limit as incomplete', () => {
        const result = buildFileDependencies(
            fileRaw({ outgoing: { total: 250, edges: [neighbor('b.ts')] }, unresolved: { total: 600, references: [] } })
        );
        expect(result.outgoing).toMatchObject({ total: 250, complete: false });
        expect(result.unresolved).toMatchObject({ total: 600, complete: false });
        expect(result.external).toMatchObject({ total: 0, complete: true });
    });

    it('caps the paths of a very large cycle', () => {
        const size = DEPENDENCY_LIMITS.cyclePaths + 10;
        const ring = Array.from({ length: size }, (_, index) => ({
            source: index === 0 ? 'a.ts' : `f${String(index).padStart(3, '0')}.ts`,
            target: index === size - 1 ? 'a.ts' : `f${String(index + 1).padStart(3, '0')}.ts`,
            typeOnly: false,
        }));
        const result = buildFileDependencies(fileRaw({ cycleEdges: ring, outgoing: { total: 1, edges: [neighbor('f001.ts')] } }));
        expect(result.cycle).toMatchObject({ inCycle: true, size, complete: false });
        expect(result.cycle.paths).toHaveLength(DEPENDENCY_LIMITS.cyclePaths);
        expect(result.outgoing.edges[0]!.inCycle).toBe(true);
    });
});

describe('buildDependencyOverview', () => {
    const totals = { nodes: 3, edges: 3, files: 5, references: { resolved: 3, unresolved: 0, external: 0 } };

    it('reports an incomplete graph without nodes or edges, but with cycles and top files', () => {
        const raw: OverviewRaw = {
            totals,
            graph: null,
            topFiles: [{ path: 'a.ts', incoming: 1, outgoing: 1 }],
            cycleEdges: [
                { source: 'a.ts', target: 'b.ts', typeOnly: false },
                { source: 'b.ts', target: 'a.ts', typeOnly: false },
            ],
        };
        const result = buildDependencyOverview(raw);
        expect(result).toMatchObject({ complete: false, nodes: [], edges: [], cyclesComputed: true });
        expect(result.totals).toMatchObject({ cycles: 1, filesWithoutEdges: 2 });
        expect(result.cycles[0]).toMatchObject({ paths: ['a.ts', 'b.ts'] });
    });

    it('reports cycles as not computed over the edge budget', () => {
        const result = buildDependencyOverview({ totals, graph: null, topFiles: [], cycleEdges: null });
        expect(result).toMatchObject({ cyclesComputed: false, cycles: [], totals: { cycles: null } });
    });
});
