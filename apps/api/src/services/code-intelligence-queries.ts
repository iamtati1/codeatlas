
import type { Pool, PoolClient } from 'pg';

/**
 * Read access to persisted code intelligence. Every query is scoped to one
 * analysis run; use `getLatestSucceededRun` to find the current snapshot.
 * Callers are responsible for authorising access to the repository.
 */
type Queryable = Pick<Pool | PoolClient, 'query'>;

export interface AnalysisRunSummary {
    id: string;
    commitSha: string;
    analyzerVersion: string;
    completedAt: Date | null;
    stats: Record<string, unknown>;
}

export interface PersistedSymbol {
    path: string;
    name: string | null;
    qualifiedName: string;
    kind: string;
    startLine: number;
    endLine: number;
    startColumn: number;
    endColumn: number;
    signature: string | null;
    exportType: string;
    modifiers: string[];
}

export interface PersistedModuleReference {
    path: string;
    ordinal: number;
    kind: string;
    specifier: string | null;
    isTypeOnly: boolean;
    startLine: number;
    resolution: 'resolved' | 'unresolved' | 'external' | null;
    resolvedPath: string | null;
}

export interface PersistedDependencyEdge {
    sourcePath: string;
    targetPath: string;
    kind: string;
    metadata: Record<string, unknown>;
}

export interface PersistedFileAnalysis {
    path: string;
    status: 'analyzed' | 'skipped' | 'timed_out' | 'failed';
    language: string | null;
    skipReason: string | null;
    errorMessage: string | null;
    symbolCount: number;
    moduleReferenceCount: number;
    diagnostics: Record<string, unknown>;
}

export async function getLatestSucceededRun(
    db: Queryable,
    repositoryId: string
): Promise<AnalysisRunSummary | null> {
    const result = await db.query(
        `
        SELECT id, commit_sha, analyzer_version, completed_at, stats
        FROM analysis_runs
        WHERE repository_id = $1 AND status = 'succeeded'
        ORDER BY completed_at DESC NULLS LAST, created_at DESC
        LIMIT 1
        `,
        [repositoryId]
    );
    const row = result.rows[0];

    return row
        ? {
              id: row.id,
              commitSha: row.commit_sha,
              analyzerVersion: row.analyzer_version,
              completedAt: row.completed_at,
              stats: row.stats,
          }
        : null;
}

export async function listSymbols(
    db: Queryable,
    analysisRunId: string
): Promise<PersistedSymbol[]> {
    const result = await db.query(
        `
        SELECT
            rf.path, s.name, s.qualified_name, s.kind, s.start_line, s.end_line,
            s.start_column, s.end_column, s.signature, s.export_type, s.modifiers
        FROM symbols s
        JOIN repository_files rf ON rf.id = s.repository_file_id
        WHERE s.analysis_run_id = $1
        ORDER BY rf.path, s.start_line, s.start_column, s.qualified_name
        `,
        [analysisRunId]
    );

    return result.rows.map((row) => ({
        path: row.path,
        name: row.name,
        qualifiedName: row.qualified_name,
        kind: row.kind,
        startLine: row.start_line,
        endLine: row.end_line,
        startColumn: row.start_column,
        endColumn: row.end_column,
        signature: row.signature,
        exportType: row.export_type,
        modifiers: row.modifiers,
    }));
}

export async function listModuleReferences(
    db: Queryable,
    analysisRunId: string
): Promise<PersistedModuleReference[]> {
    const result = await db.query(
        `
        SELECT
            rf.path, mr.ordinal, mr.kind, mr.specifier, mr.is_type_only,
            mr.start_line, mr.resolution, target.path AS resolved_path
        FROM module_references mr
        JOIN repository_files rf ON rf.id = mr.repository_file_id
        LEFT JOIN repository_files target ON target.id = mr.resolved_file_id
        WHERE mr.analysis_run_id = $1
        ORDER BY rf.path, mr.ordinal
        `,
        [analysisRunId]
    );

    return result.rows.map((row) => ({
        path: row.path,
        ordinal: row.ordinal,
        kind: row.kind,
        specifier: row.specifier,
        isTypeOnly: row.is_type_only,
        startLine: row.start_line,
        resolution: row.resolution,
        resolvedPath: row.resolved_path,
    }));
}

export async function listDependencyEdges(
    db: Queryable,
    analysisRunId: string
): Promise<PersistedDependencyEdge[]> {
    const result = await db.query(
        `
        SELECT source.path AS source_path, target.path AS target_path, e.kind, e.metadata
        FROM dependency_edges e
        JOIN repository_files source ON source.id = e.source_file_id
        JOIN repository_files target ON target.id = e.target_file_id
        WHERE e.analysis_run_id = $1
        ORDER BY source.path, target.path, e.kind
        `,
        [analysisRunId]
    );

    return result.rows.map((row) => ({
        sourcePath: row.source_path,
        targetPath: row.target_path,
        kind: row.kind,
        metadata: row.metadata,
    }));
}

export async function listFileAnalyses(
    db: Queryable,
    analysisRunId: string
): Promise<PersistedFileAnalysis[]> {
    const result = await db.query(
        `
        SELECT
            rf.path, fa.status, fa.language, fa.skip_reason, fa.error_message,
            fa.symbol_count, fa.module_reference_count, fa.diagnostics
        FROM file_analyses fa
        JOIN repository_files rf ON rf.id = fa.repository_file_id
        WHERE fa.analysis_run_id = $1
        ORDER BY rf.path
        `,
        [analysisRunId]
    );

    return result.rows.map((row) => ({
        path: row.path,
        status: row.status,
        language: row.language,
        skipReason: row.skip_reason,
        errorMessage: row.error_message,
        symbolCount: row.symbol_count,
        moduleReferenceCount: row.module_reference_count,
        diagnostics: row.diagnostics,
    }));
}
