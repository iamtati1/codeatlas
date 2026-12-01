import type { PoolClient } from 'pg';
import { analyzeCycles, type CycleAnalysis, type GraphEdge } from './dependency-graph.js';
import { classifyFile, getFileRow, type ExplorerContext, type FileStateRow, type FileStatus } from './explorer-queries.js';

/**
 * File-level dependency graph reads.
 *
 * `load*` functions run inside the request's read snapshot and only query.
 * `build*` functions are pure and run after the transaction commits, so the
 * database connection is not held while cycles are computed.
 */

export const DEPENDENCY_LIMITS = {
    /** Repository view: largest graph returned in full. */
    overviewNodes: 500,
    overviewEdges: 2_000,
    /** Most-connected files offered when the repository graph is too large. */
    topFiles: 50,
    /** Neighbors returned per direction for one file. */
    neighbors: 200,
    unresolved: 500,
    external: 200,
    /** Line numbers kept per grouped reference. */
    lines: 100,
    /** Above this many edges in a run, cycles are not computed. */
    cycleEdgeBudget: 50_000,
    cycles: 100,
    cyclePaths: 50,
} as const;

/** File-level import edges of one run (excludes any future symbol-level edges). */
const RUN_EDGES = `
    e.analysis_run_id = $1
    AND e.kind = 'imports'
    AND e.source_symbol_id IS NULL
    AND e.target_symbol_id IS NULL
`;

/** Columns `classifyFile` needs, for a `repository_files` alias `rf` and run `$1`. */
const FILE_STATE_COLUMNS = `
    rf.path, rf.language, rf.size_bytes, rf.is_binary, rf.content_sha256,
    (SELECT fa.status FROM file_analyses fa
      WHERE fa.repository_file_id = rf.id AND fa.analysis_run_id = $1) AS analysis_status,
    EXISTS (SELECT 1 FROM code_chunks c
      WHERE c.repository_file_id = rf.id AND c.analysis_run_id = $1) AS has_chunks
`;

interface FileStateWithPath extends FileStateRow {
    path: string;
    language: string | null;
}

export interface DependencyNode {
    path: string;
    status: FileStatus;
    language: string | null;
}

function toNode(row: FileStateWithPath): DependencyNode {
    return { path: row.path, status: classifyFile(row), language: row.language };
}

interface EdgeMetadata {
    referenceKinds?: string[];
    specifiers?: string[];
    lines?: number[];
    referenceCount?: number;
    typeOnly?: boolean;
}

function edgeDetails(metadata: EdgeMetadata) {
    return {
        referenceCount: metadata.referenceCount ?? 0,
        referenceKinds: metadata.referenceKinds ?? [],
        specifiers: metadata.specifiers ?? [],
        lines: (metadata.lines ?? []).slice(0, DEPENDENCY_LIMITS.lines),
        typeOnly: metadata.typeOnly === true,
    };
}

async function countRunEdges(db: PoolClient, runId: string): Promise<number> {
    const result = await db.query(`SELECT count(*)::int AS count FROM dependency_edges e WHERE ${RUN_EDGES}`, [runId]);
    return result.rows[0].count;
}

/** Every edge of the run as paths, for cycle detection; null over the budget. */
async function loadCycleEdges(db: PoolClient, runId: string, edgeCount: number): Promise<GraphEdge[] | null> {
    if (edgeCount > DEPENDENCY_LIMITS.cycleEdgeBudget) return null;

    const result = await db.query(
        `
        SELECT source.path AS source, target.path AS target,
               coalesce((e.metadata->>'typeOnly')::boolean, false) AS type_only
        FROM dependency_edges e
        JOIN repository_files source ON source.id = e.source_file_id
        JOIN repository_files target ON target.id = e.target_file_id
        WHERE ${RUN_EDGES}
        `,
        [runId]
    );

    return result.rows.map((row) => ({ source: row.source, target: row.target, typeOnly: row.type_only }));
}

// ---- one file and its immediate neighbors -----------------------------------

export interface NeighborEdge extends DependencyNode, ReturnType<typeof edgeDetails> {
    mutual: boolean;
    /** Both files are in the same cycle; null when cycles were not computed. */
    inCycle: boolean | null;
}

export interface FileDependenciesRaw {
    file: DependencyNode;
    outgoing: { total: number; edges: Omit<NeighborEdge, 'inCycle'>[] };
    incoming: { total: number; edges: Omit<NeighborEdge, 'inCycle'>[] };
    selfReferences: { specifier: string; kind: string; lines: number[] }[];
    unresolved: { total: number; references: { specifier: string; kind: string; typeOnly: boolean; lines: number[] }[] };
    external: { total: number; specifiers: { specifier: string; kinds: string[]; count: number; lines: number[] }[] };
    cycleEdges: GraphEdge[] | null;
}

export async function loadFileDependencies(db: PoolClient, context: ExplorerContext, path: string): Promise<FileDependenciesRaw> {
    const runId = context.snapshot.runId;
    const file = await getFileRow(db, context, path);

    const neighbors = async (direction: 'outgoing' | 'incoming') => {
        const [self, other] = direction === 'outgoing' ? ['source_file_id', 'target_file_id'] : ['target_file_id', 'source_file_id'];
        const result = await db.query(
            `
            SELECT ${FILE_STATE_COLUMNS}, e.metadata, count(*) OVER ()::int AS total,
                   EXISTS (
                       SELECT 1 FROM dependency_edges r
                       WHERE r.analysis_run_id = $1 AND r.kind = 'imports'
                         AND r.source_symbol_id IS NULL AND r.target_symbol_id IS NULL
                         AND r.source_file_id = e.target_file_id AND r.target_file_id = e.source_file_id
                   ) AS mutual
            FROM dependency_edges e
            JOIN repository_files rf ON rf.id = e.${other}
            WHERE ${RUN_EDGES} AND e.${self} = $2
            ORDER BY rf.path COLLATE "C"
            LIMIT $3
            `,
            [runId, file.id, DEPENDENCY_LIMITS.neighbors]
        );

        return {
            total: result.rows[0]?.total ?? 0,
            edges: result.rows.map((row) => ({ ...toNode(row), ...edgeDetails(row.metadata), mutual: row.mutual })),
        };
    };

    const outgoing = await neighbors('outgoing');
    const incoming = await neighbors('incoming');

    const self = await db.query(
        `
        SELECT specifier, kind::text, (array_agg(start_line ORDER BY start_line))[1:$3] AS lines
        FROM module_references
        WHERE analysis_run_id = $1 AND repository_file_id = $2
          AND resolution = 'resolved' AND resolved_file_id = $2
        GROUP BY specifier, kind
        ORDER BY specifier COLLATE "C", kind
        `,
        [runId, file.id, DEPENDENCY_LIMITS.lines]
    );

    const unresolved = await db.query(
        `
        SELECT specifier, kind::text, is_type_only, (array_agg(start_line ORDER BY start_line))[1:$4] AS lines,
               count(*) OVER ()::int AS total
        FROM module_references
        WHERE analysis_run_id = $1 AND repository_file_id = $2 AND resolution = 'unresolved'
        GROUP BY specifier, kind, is_type_only
        ORDER BY specifier COLLATE "C", kind, is_type_only
        LIMIT $3
        `,
        [runId, file.id, DEPENDENCY_LIMITS.unresolved, DEPENDENCY_LIMITS.lines]
    );

    const external = await db.query(
        `
        SELECT specifier,
               array_agg(DISTINCT kind::text ORDER BY kind::text) AS kinds,
               count(*)::int AS count,
               (array_agg(start_line ORDER BY start_line))[1:$4] AS lines,
               count(*) OVER ()::int AS total
        FROM module_references
        WHERE analysis_run_id = $1 AND repository_file_id = $2 AND resolution = 'external'
        GROUP BY specifier
        ORDER BY specifier COLLATE "C"
        LIMIT $3
        `,
        [runId, file.id, DEPENDENCY_LIMITS.external, DEPENDENCY_LIMITS.lines]
    );

    const edgeCount = await countRunEdges(db, runId);

    return {
        file: toNode(file),
        outgoing,
        incoming,
        selfReferences: self.rows.map((row) => ({ specifier: row.specifier, kind: row.kind, lines: row.lines })),
        unresolved: {
            total: unresolved.rows[0]?.total ?? 0,
            references: unresolved.rows.map((row) => ({
                specifier: row.specifier,
                kind: row.kind,
                typeOnly: row.is_type_only,
                lines: row.lines,
            })),
        },
        external: {
            total: external.rows[0]?.total ?? 0,
            specifiers: external.rows.map((row) => ({ specifier: row.specifier, kinds: row.kinds, count: row.count, lines: row.lines })),
        },
        cycleEdges: await loadCycleEdges(db, runId, edgeCount),
    };
}

export interface FileCycle {
    computed: boolean;
    inCycle: boolean;
    size: number;
    typeOnlyDependent: boolean;
    paths: string[];
    complete: boolean;
}

export function buildFileDependencies(raw: FileDependenciesRaw) {
    const analysis: CycleAnalysis | null = raw.cycleEdges ? analyzeCycles(raw.cycleEdges) : null;
    const focusCycleId = analysis?.cycleOf.get(raw.file.path);
    const focusCycle = focusCycleId === undefined ? undefined : analysis!.cycles[focusCycleId - 1];

    const withCycle = (edges: Omit<NeighborEdge, 'inCycle'>[]): NeighborEdge[] =>
        edges.map((edge) => ({
            ...edge,
            inCycle: analysis ? focusCycleId !== undefined && analysis.cycleOf.get(edge.path) === focusCycleId : null,
        }));

    const cycle: FileCycle = {
        computed: analysis !== null,
        inCycle: focusCycle !== undefined,
        size: focusCycle?.paths.length ?? 0,
        typeOnlyDependent: focusCycle?.typeOnlyDependent ?? false,
        paths: focusCycle?.paths.slice(0, DEPENDENCY_LIMITS.cyclePaths) ?? [],
        complete: (focusCycle?.paths.length ?? 0) <= DEPENDENCY_LIMITS.cyclePaths,
    };

    return {
        file: raw.file,
        outgoing: { total: raw.outgoing.total, complete: raw.outgoing.edges.length === raw.outgoing.total, edges: withCycle(raw.outgoing.edges) },
        incoming: { total: raw.incoming.total, complete: raw.incoming.edges.length === raw.incoming.total, edges: withCycle(raw.incoming.edges) },
        selfReferences: raw.selfReferences,
        unresolved: { ...raw.unresolved, complete: raw.unresolved.references.length === raw.unresolved.total },
        external: { ...raw.external, complete: raw.external.specifiers.length === raw.external.total },
        cycle,
        limits: { neighbors: DEPENDENCY_LIMITS.neighbors, unresolved: DEPENDENCY_LIMITS.unresolved, external: DEPENDENCY_LIMITS.external },
    };
}
