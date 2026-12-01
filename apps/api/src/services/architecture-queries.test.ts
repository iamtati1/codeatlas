import { describe, expect, it } from 'vitest';
import { buildArchitectureSummary, type ArchitectureRaw } from './architecture-queries.js';
import type { ExplorerContext } from './explorer-queries.js';

const context = (treeTruncated = false): ExplorerContext => ({
    repositoryId: 'repo',
    snapshot: { runId: 'run-1', commitSha: 'abc', completedAt: null, analyzerVersion: 'v', treeTruncated },
});

const group = (overrides: Partial<ArchitectureRaw['fileGroups'][number]>): ArchitectureRaw['fileGroups'][number] => ({
    is_binary: false,
    is_empty: false,
    hash_missing: false,
    analysis_status: 'analyzed',
    skip_reason: null,
    has_chunks: true,
    language: 'typescript',
    files: 1,
    syntax_errors: 0,
    symbol_limit_hit: 0,
    ...overrides,
});

function raw(overrides: Partial<ArchitectureRaw> = {}): ArchitectureRaw {
    return {
        run: { totalFiles: 0 },
        latestRun: { id: 'run-1', status: 'succeeded', createdAt: new Date(0), completedAt: new Date(0), errorSummary: null },
        fileGroups: [],
        symbolGroups: [],
        topSymbolFiles: { total: 0, files: [] },
        failedFiles: { total: 0, files: [] },
        dependencies: dependencies(),
        ...overrides,
    };
}

function dependencies(overrides: Partial<ArchitectureRaw['dependencies']> = {}): ArchitectureRaw['dependencies'] {
    return {
        edges: { total: 0, typeOnly: 0 },
        references: { resolved: 0, unresolved: 0, external: 0, typeOnly: 0, selfReferences: 0, externalSpecifiers: 0 },
        topIncoming: { total: 0, files: [] },
        topOutgoing: { total: 0, files: [] },
        cycleEdges: [],
        ...overrides,
    };
}

describe('buildArchitectureSummary', () => {
    it('reports confirmed zeros for an empty snapshot, with every key present', () => {
        const summary = buildArchitectureSummary(raw(), context());
        expect(summary.files).toEqual({
            inTree: 0,
            stored: 0,
            leftoverFromEarlierTree: 0,
            byStatus: { analyzed: 0, skipped: 0, timed_out: 0, failed: 0, binary: 0, empty: 0, oversized: 0, unanalyzed: 0, not_in_snapshot: 0 },
            skippedByReason: { unsupported_language: 0, generated_path: 0, empty: 0, minified: 0 },
        });
        expect(summary.symbols.byKind).toEqual({
            function: 0, class: 0, interface: 0, type: 0, variable: 0, method: 0, enum: 0, module: 0, unknown: 0,
        });
        expect(summary.languages).toEqual({ totalFiles: 0, analyzedFiles: 0, entries: [] });
        expect(summary.complete).toBe(true);
    });

    it('classifies groups with the Phase 2 rules and keeps unknown skip reasons visible', () => {
        const summary = buildArchitectureSummary(
            raw({
                run: { totalFiles: 6 },
                fileGroups: [
                    group({ files: 2, syntax_errors: 1, symbol_limit_hit: 1 }),
                    group({ is_binary: true, analysis_status: null, has_chunks: false, language: null }),
                    group({ is_empty: true, analysis_status: null, has_chunks: false }),
                    group({ hash_missing: true, analysis_status: null, has_chunks: false }),
                    group({ analysis_status: 'skipped', skip_reason: 'future_reason', language: null }),
                ],
            }),
            context()
        );
        expect(summary.files.byStatus).toMatchObject({ analyzed: 2, binary: 1, empty: 1, oversized: 1, skipped: 1 });
        expect(summary.files.skippedByReason).toMatchObject({ future_reason: 1, unsupported_language: 0 });
        expect(summary.health).toMatchObject({ syntaxErrors: 1, symbolLimitHit: 1 });
    });

    it('distinguishes a stored file with no outcome (unanalyzed) from one not in the snapshot', () => {
        const summary = buildArchitectureSummary(
            raw({
                fileGroups: [
                    group({ analysis_status: null, has_chunks: true }),
                    group({ analysis_status: null, has_chunks: false, files: 3 }),
                ],
            }),
            context(true)
        );
        expect(summary.files.byStatus).toMatchObject({ unanalyzed: 1, not_in_snapshot: 3 });
        expect(summary.health).toMatchObject({ unanalyzed: 1, notInSnapshot: 3, treeTruncated: true });
        expect(summary.complete).toBe(false);
    });

    it('reports unknown tree size and leftovers as null, never zero', () => {
        const summary = buildArchitectureSummary(raw({ run: { totalFiles: null }, fileGroups: [group({ files: 4 })] }), context());
        expect(summary.files).toMatchObject({ inTree: null, stored: 4, leftoverFromEarlierTree: null });
        expect(summary.health.leftoverFromEarlierTree).toBeNull();
    });

    it('orders languages by file count with "not recognized" last, and attributes symbols to languages', () => {
        const summary = buildArchitectureSummary(
            raw({
                fileGroups: [
                    group({ language: null, analysis_status: 'skipped', skip_reason: 'unsupported_language', files: 9 }),
                    group({ language: 'tsx', files: 2 }),
                    group({ language: 'javascript', files: 2 }),
                    group({ language: 'typescript', files: 5 }),
                ],
                symbolGroups: [
                    { kind: 'function', language: 'typescript', symbols: 7 },
                    { kind: 'class', language: 'tsx', symbols: 1 },
                ],
            }),
            context()
        );
        expect(summary.languages.entries.map((entry) => entry.language)).toEqual(['typescript', 'javascript', 'tsx', null]);
        expect(summary.languages.entries[0]).toEqual({ language: 'typescript', files: 5, analyzedFiles: 5, symbols: 7 });
        expect(summary.languages.analyzedFiles).toBe(9);
        expect(summary.symbols).toMatchObject({ total: 8, byKind: { function: 7, class: 1 } });
    });

    it('describes the latest run, exposing its error only when it failed', () => {
        const failed = buildArchitectureSummary(
            raw({ latestRun: { id: 'run-2', status: 'failed', createdAt: new Date(1), completedAt: new Date(2), errorSummary: 'boom' } }),
            context()
        );
        expect(failed.latestRun).toMatchObject({ status: 'failed', isSnapshot: false, errorSummary: 'boom' });

        const succeeded = buildArchitectureSummary(
            raw({ latestRun: { id: 'run-1', status: 'succeeded', createdAt: new Date(1), completedAt: new Date(2), errorSummary: 'stale' } }),
            context()
        );
        expect(succeeded.latestRun).toMatchObject({ isSnapshot: true, errorSummary: null });
    });

    it('marks capped lists as incomplete', () => {
        const summary = buildArchitectureSummary(
            raw({
                topSymbolFiles: { total: 30, files: [{ path: 'a.ts', language: 'typescript', symbols: 9 }] },
                failedFiles: { total: 25, files: [{ path: 'b.ts', status: 'failed', error: 'x' }] },
            }),
            context()
        );
        expect(summary.symbols.topFiles).toMatchObject({ total: 30, complete: false });
        expect(summary.health.failedFiles).toMatchObject({ total: 25, complete: false });
    });

    it('summarizes cycles with Phase 3 semantics, including type-only cycles', () => {
        const summary = buildArchitectureSummary(
            raw({
                dependencies: dependencies({
                    cycleEdges: [
                        { source: 'a.ts', target: 'b.ts', typeOnly: false },
                        { source: 'b.ts', target: 'a.ts', typeOnly: false },
                        { source: 'x.ts', target: 'y.ts', typeOnly: false },
                        { source: 'y.ts', target: 'z.ts', typeOnly: true },
                        { source: 'z.ts', target: 'x.ts', typeOnly: false },
                    ],
                }),
            }),
            context()
        );
        expect(summary.dependencies.cycles).toEqual({
            computed: true,
            edgeBudget: 50_000,
            count: 2,
            largest: 3,
            typeOnlyDependent: 1,
            filesInCycles: 5,
        });
    });

    it('reports cycles as not computed, never zero, when the edge budget prevented it', () => {
        const summary = buildArchitectureSummary(raw({ dependencies: dependencies({ cycleEdges: null }) }), context());
        expect(summary.dependencies.cycles).toEqual({
            computed: false,
            edgeBudget: 50_000,
            count: null,
            largest: null,
            typeOnlyDependent: null,
            filesInCycles: null,
        });
    });

    it('reports a confirmed zero for a graph without edges, and marks capped rankings', () => {
        const empty = buildArchitectureSummary(raw(), context());
        expect(empty.dependencies.cycles).toMatchObject({ computed: true, count: 0, largest: 0 });
        expect(empty.dependencies.topIncoming).toEqual({ total: 0, complete: true, files: [] });

        const capped = buildArchitectureSummary(
            raw({ dependencies: dependencies({ topOutgoing: { total: 14, files: [{ path: 'hub.ts', count: 40 }] } }) }),
            context()
        );
        expect(capped.dependencies.topOutgoing).toMatchObject({ total: 14, complete: false });
        expect(capped.health.unresolvedReferences).toBe(0);
    });
});
