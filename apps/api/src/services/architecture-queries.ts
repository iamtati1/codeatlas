import type { PoolClient } from 'pg';
import { SYMBOL_KINDS } from '../analysis/types.js';
import { analyzeCycles, type GraphEdge } from './dependency-graph.js';
import { countRunEdges, DEPENDENCY_LIMITS, loadCycleEdges, RUN_EDGES } from './dependency-queries.js';
import { classifyFile, type ExplorerContext, type FileStatus } from './explorer-queries.js';

/**
 * Architecture overview: repository-wide metrics for one analysis snapshot.
 *
 * Every number comes from the latest successful run selected by
 * `resolveExplorerContext`, read inside that request's single read
 * snapshot. Run work counters in `analysis_runs.stats` (filesSkipped,
 * filesAnalyzed, ...) describe what one ingestion did, not the snapshot,
 * so they are never used here; only `totalFiles` and `treeTruncated` are.
 *
 * `load*` only queries; `build*` is pure and runs after the transaction,
 * so cycle detection (Phase 3's, with its edge budget) holds no connection.
 */

export const ARCHITECTURE_LIMITS = {
    topFiles: 10,
    failedFiles: 20,
} as const;

const FILE_STATUSES: readonly FileStatus[] = [
    'analyzed',
    'skipped',
    'timed_out',
    'failed',
    'binary',
    'empty',
    'oversized',
    'unanalyzed',
    'not_in_snapshot',
];

/** Analyzer skip reasons (analysis/analyze-file.ts). */
const SKIP_REASONS = ['unsupported_language', 'generated_path', 'empty', 'minified'] as const;

/** One group of files that share every input `classifyFile` uses, plus language. */
interface FileGroupRow {
    is_binary: boolean;
    is_empty: boolean;
    hash_missing: boolean;
    analysis_status: string | null;
    skip_reason: string | null;
    has_chunks: boolean;
    language: string | null;
    files: number;
    syntax_errors: number;
    symbol_limit_hit: number;
}

export interface ArchitectureRaw {
    run: { totalFiles: number | null };
    latestRun: { id: string; status: string; createdAt: Date; completedAt: Date | null; errorSummary: string | null } | null;
    fileGroups: FileGroupRow[];
    symbolGroups: { kind: string; language: string | null; symbols: number }[];
    topSymbolFiles: { total: number; files: { path: string; language: string | null; symbols: number }[] };
    failedFiles: { total: number; files: { path: string; status: string; error: string | null }[] };
    dependencies: DependencySummaryRaw;
}

interface RankedFiles {
    total: number;
    files: { path: string; count: number }[];
}

export interface DependencySummaryRaw {
    edges: { total: number; typeOnly: number };
    references: {
        resolved: number;
        unresolved: number;
        external: number;
        typeOnly: number;
        selfReferences: number;
        externalSpecifiers: number;
    };
    topIncoming: RankedFiles;
    topOutgoing: RankedFiles;
    /** Every edge of the run for cycle detection; null over Phase 3's budget. */
    cycleEdges: GraphEdge[] | null;
}

/**
 * Dependency totals from the Phase 3 data of the same run: file-to-file
 * edges (dependency_edges) and import statements by resolution
 * (module_references) are different units and are reported separately.
 */
async function loadDependencySummary(db: PoolClient, runId: string): Promise<DependencySummaryRaw> {
    const edges = await db.query(
        `
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE coalesce(e.metadata->>'typeOnly', '') = 'true')::int AS type_only
        FROM dependency_edges e
        WHERE ${RUN_EDGES}
        `,
        [runId]
    );

    const references = await db.query(
        `
        SELECT count(*) FILTER (WHERE resolution = 'resolved')::int AS resolved,
               count(*) FILTER (WHERE resolution = 'unresolved')::int AS unresolved,
               count(*) FILTER (WHERE resolution = 'external')::int AS external,
               count(*) FILTER (WHERE resolution IS NOT NULL AND is_type_only)::int AS type_only,
               count(*) FILTER (WHERE resolution = 'resolved' AND resolved_file_id = repository_file_id)::int AS self_references,
               count(DISTINCT specifier) FILTER (WHERE resolution = 'external')::int AS external_specifiers
        FROM module_references
        WHERE analysis_run_id = $1
        `,
        [runId]
    );

    const ranked = async (column: 'source_file_id' | 'target_file_id'): Promise<RankedFiles> => {
        const result = await db.query(
            `
            SELECT rf.path, count(*)::int AS count, count(*) OVER ()::int AS total
            FROM dependency_edges e
            JOIN repository_files rf ON rf.id = e.${column}
            WHERE ${RUN_EDGES}
            GROUP BY rf.path
            ORDER BY count(*) DESC, rf.path COLLATE "C"
            LIMIT $2
            `,
            [runId, ARCHITECTURE_LIMITS.topFiles]
        );
        return { total: result.rows[0]?.total ?? 0, files: result.rows.map((row) => ({ path: row.path, count: row.count })) };
    };

    const totals = edges.rows[0];
    const refs = references.rows[0];

    return {
        edges: { total: totals.total, typeOnly: totals.type_only },
        references: {
            resolved: refs.resolved,
            unresolved: refs.unresolved,
            external: refs.external,
            typeOnly: refs.type_only,
            selfReferences: refs.self_references,
            externalSpecifiers: refs.external_specifiers,
        },
        topIncoming: await ranked('target_file_id'),
        topOutgoing: await ranked('source_file_id'),
        cycleEdges: await loadCycleEdges(db, runId, await countRunEdges(db, runId)),
    };
}

export async function loadArchitectureSummary(db: PoolClient, context: ExplorerContext): Promise<ArchitectureRaw> {
    const runId = context.snapshot.runId;

    const run = await db.query(
        `SELECT CASE WHEN jsonb_typeof(stats->'totalFiles') = 'number' THEN (stats->>'totalFiles')::int END AS total_files
         FROM analysis_runs WHERE id = $1`,
        [runId]
    );

    // The newest run of any status, read in the same snapshot, so the UI can
    // say a newer analysis is running or failed without mixing its data in.
    const latest = await db.query(
        `SELECT id, status::text, created_at, completed_at, error_summary
         FROM analysis_runs WHERE repository_id = $1
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [context.repositoryId]
    );

    // Group by classifyFile's inputs so the classification itself stays in
    // one place (TypeScript). The chunk probe only runs when it can matter.
    const files = await db.query<FileGroupRow>(
        `
        SELECT f.is_binary, f.is_empty, f.hash_missing, f.analysis_status, f.skip_reason, f.has_chunks, f.language,
               count(*)::int AS files,
               count(*) FILTER (WHERE f.syntax_errors)::int AS syntax_errors,
               count(*) FILTER (WHERE f.limit_hit)::int AS symbol_limit_hit
        FROM (
            SELECT rf.is_binary,
                   rf.size_bytes = 0 AS is_empty,
                   rf.content_sha256 IS NULL AS hash_missing,
                   fa.status::text AS analysis_status,
                   fa.skip_reason,
                   rf.language,
                   coalesce(fa.diagnostics->>'hasSyntaxErrors', '') = 'true' AS syntax_errors,
                   coalesce(fa.diagnostics->>'limitHit', '') = 'max_symbols' AS limit_hit,
                   CASE
                       WHEN fa.status IS NULL AND NOT rf.is_binary AND rf.size_bytes > 0 AND rf.content_sha256 IS NOT NULL
                       THEN EXISTS (
                           SELECT 1 FROM code_chunks c
                           WHERE c.repository_file_id = rf.id AND c.analysis_run_id = $1
                       )
                       ELSE false
                   END AS has_chunks
            FROM repository_files rf
            LEFT JOIN file_analyses fa ON fa.repository_file_id = rf.id AND fa.analysis_run_id = $1
            WHERE rf.repository_id = $2
        ) f
        GROUP BY f.is_binary, f.is_empty, f.hash_missing, f.analysis_status, f.skip_reason, f.has_chunks, f.language
        `,
        [runId, context.repositoryId]
    );

    const symbols = await db.query(
        `
        SELECT s.kind::text AS kind, rf.language, count(*)::int AS symbols
        FROM symbols s
        JOIN repository_files rf ON rf.id = s.repository_file_id
        WHERE s.analysis_run_id = $1
        GROUP BY s.kind, rf.language
        `,
        [runId]
    );

    const topSymbolFiles = await db.query(
        `
        SELECT rf.path, rf.language, fa.symbol_count AS symbols, count(*) OVER ()::int AS total
        FROM file_analyses fa
        JOIN repository_files rf ON rf.id = fa.repository_file_id
        WHERE fa.analysis_run_id = $1 AND fa.symbol_count > 0
        ORDER BY fa.symbol_count DESC, rf.path COLLATE "C"
        LIMIT $2
        `,
        [runId, ARCHITECTURE_LIMITS.topFiles]
    );

    const failed = await db.query(
        `
        SELECT rf.path, fa.status::text AS status, fa.error_message, count(*) OVER ()::int AS total
        FROM file_analyses fa
        JOIN repository_files rf ON rf.id = fa.repository_file_id
        WHERE fa.analysis_run_id = $1 AND fa.status IN ('failed', 'timed_out')
        ORDER BY rf.path COLLATE "C"
        LIMIT $2
        `,
        [runId, ARCHITECTURE_LIMITS.failedFiles]
    );

    const latestRow = latest.rows[0];

    return {
        run: { totalFiles: run.rows[0]?.total_files ?? null },
        latestRun: latestRow
            ? {
                  id: latestRow.id,
                  status: latestRow.status,
                  createdAt: latestRow.created_at,
                  completedAt: latestRow.completed_at,
                  errorSummary: latestRow.error_summary,
              }
            : null,
        fileGroups: files.rows,
        symbolGroups: symbols.rows,
        topSymbolFiles: {
            total: topSymbolFiles.rows[0]?.total ?? 0,
            files: topSymbolFiles.rows.map((row) => ({ path: row.path, language: row.language, symbols: row.symbols })),
        },
        failedFiles: {
            total: failed.rows[0]?.total ?? 0,
            files: failed.rows.map((row) => ({ path: row.path, status: row.status, error: row.error_message })),
        },
        dependencies: await loadDependencySummary(db, runId),
    };
}

/** Cycle summary via Phase 3's analysis; null fields when the budget prevented it. */
function summarizeCycles(cycleEdges: GraphEdge[] | null) {
    if (!cycleEdges) {
        return { computed: false, edgeBudget: DEPENDENCY_LIMITS.cycleEdgeBudget, count: null, largest: null, typeOnlyDependent: null, filesInCycles: null };
    }
    const { cycles } = analyzeCycles(cycleEdges);
    return {
        computed: true,
        edgeBudget: DEPENDENCY_LIMITS.cycleEdgeBudget,
        count: cycles.length,
        largest: cycles[0]?.paths.length ?? 0,
        typeOnlyDependent: cycles.filter((cycle) => cycle.typeOnlyDependent).length,
        filesInCycles: cycles.reduce((sum, cycle) => sum + cycle.paths.length, 0),
    };
}

const ranked = (list: RankedFiles) => ({ total: list.total, complete: list.files.length === list.total, files: list.files });

function zeroes<K extends string>(keys: readonly K[]): Record<K, number> {
    return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

/** Orders languages by file count, then name; "not recognized" (null) last. */
function compareLanguages(left: { language: string | null; files: number }, right: { language: string | null; files: number }) {
    if (left.language === null) return 1;
    if (right.language === null) return -1;
    return right.files - left.files || (left.language < right.language ? -1 : 1);
}

export function buildArchitectureSummary(raw: ArchitectureRaw, context: ExplorerContext) {
    const treeTruncated = context.snapshot.treeTruncated;
    const byStatus = zeroes(FILE_STATUSES);
    const skippedByReason: Record<string, number> = zeroes(SKIP_REASONS);
    const languages = new Map<string | null, { language: string | null; files: number; analyzedFiles: number; symbols: number }>();
    let stored = 0;
    let syntaxErrors = 0;
    let symbolLimitHit = 0;

    for (const group of raw.fileGroups) {
        const status = classifyFile({
            is_binary: group.is_binary,
            size_bytes: group.is_empty ? 0 : 1,
            content_sha256: group.hash_missing ? null : 'present',
            analysis_status: group.analysis_status,
            has_chunks: group.has_chunks,
        });

        stored += group.files;
        byStatus[status] += group.files;
        if (status === 'skipped') {
            const reason = group.skip_reason ?? 'unknown';
            skippedByReason[reason] = (skippedByReason[reason] ?? 0) + group.files;
        }
        syntaxErrors += group.syntax_errors;
        symbolLimitHit += group.symbol_limit_hit;

        const entry = languages.get(group.language) ?? { language: group.language, files: 0, analyzedFiles: 0, symbols: 0 };
        entry.files += group.files;
        if (status === 'analyzed') entry.analyzedFiles += group.files;
        languages.set(group.language, entry);
    }

    const byKind = zeroes(SYMBOL_KINDS);
    let totalSymbols = 0;
    for (const group of raw.symbolGroups) {
        byKind[group.kind as keyof typeof byKind] = (byKind[group.kind as keyof typeof byKind] ?? 0) + group.symbols;
        totalSymbols += group.symbols;
        const entry = languages.get(group.language) ?? { language: group.language, files: 0, analyzedFiles: 0, symbols: 0 };
        entry.symbols += group.symbols;
        languages.set(group.language, entry);
    }

    const inTree = raw.run.totalFiles;
    // Only a truncated tree leaves earlier files behind (complete trees delete
    // missing files), but report any difference rather than assume it is zero.
    const leftoverFromEarlierTree = inTree === null ? null : Math.max(0, stored - inTree);

    return {
        complete: !treeTruncated,
        latestRun: raw.latestRun
            ? {
                  status: raw.latestRun.status,
                  createdAt: raw.latestRun.createdAt,
                  completedAt: raw.latestRun.completedAt,
                  errorSummary: raw.latestRun.status === 'failed' ? raw.latestRun.errorSummary : null,
                  isSnapshot: raw.latestRun.id === context.snapshot.runId,
              }
            : null,
        files: {
            inTree,
            stored,
            leftoverFromEarlierTree,
            byStatus,
            skippedByReason,
        },
        languages: {
            /** Denominators for percentages: all stored files, and analyzed files. */
            totalFiles: stored,
            analyzedFiles: byStatus.analyzed,
            entries: [...languages.values()].sort(compareLanguages),
        },
        symbols: {
            total: totalSymbols,
            byKind,
            topFiles: {
                total: raw.topSymbolFiles.total,
                complete: raw.topSymbolFiles.files.length === raw.topSymbolFiles.total,
                files: raw.topSymbolFiles.files,
            },
        },
        health: {
            treeTruncated,
            leftoverFromEarlierTree,
            failed: byStatus.failed,
            timedOut: byStatus.timed_out,
            unanalyzed: byStatus.unanalyzed,
            notInSnapshot: byStatus.not_in_snapshot,
            syntaxErrors,
            symbolLimitHit,
            unresolvedReferences: raw.dependencies.references.unresolved,
            failedFiles: {
                total: raw.failedFiles.total,
                complete: raw.failedFiles.files.length === raw.failedFiles.total,
                files: raw.failedFiles.files,
            },
        },
        dependencies: {
            edges: raw.dependencies.edges,
            references: raw.dependencies.references,
            topIncoming: ranked(raw.dependencies.topIncoming),
            topOutgoing: ranked(raw.dependencies.topOutgoing),
            cycles: summarizeCycles(raw.dependencies.cycleEdges),
        },
        limits: { ...ARCHITECTURE_LIMITS },
    };
}
