
import type { PoolClient } from 'pg';
import { createModuleResolver } from './module-resolver.js';

export interface DependencyResolutionStats {
    referencesConsidered: number;
    resolved: number;
    unresolved: number;
    external: number;
    /** Resolved references that point at their own file (no edge is created). */
    selfReferences: number;
    edgesCreated: number;
}

interface ReferenceRow {
    id: string;
    repository_file_id: string;
    path: string;
    kind: string;
    specifier: string;
    is_type_only: boolean;
    start_line: number;
}

interface EdgeAccumulator {
    sourceFileId: string;
    targetFileId: string;
    referenceKinds: Set<string>;
    specifiers: Set<string>;
    lines: Set<number>;
    referenceCount: number;
    allTypeOnly: boolean;
}

/**
 * Resolves every module reference of an analysis run against the
 * repository's current files, records each reference's resolution, and
 * writes one `imports` edge per (source file, target file) pair.
 *
 * Must run inside the caller's transaction, after the run's module
 * references are written and removed files are deleted.
 */
export async function resolveRunDependencies(
    client: PoolClient,
    repositoryId: string,
    analysisRunId: string
): Promise<DependencyResolutionStats> {
    const fileResult = await client.query<{ id: string; path: string }>(
        'SELECT id, path FROM repository_files WHERE repository_id = $1',
        [repositoryId]
    );
    const fileIdByPath = new Map(fileResult.rows.map((row) => [row.path, row.id]));
    const resolver = createModuleResolver(fileIdByPath.keys());

    const referenceResult = await client.query<ReferenceRow>(
        `
        SELECT
            mr.id,
            mr.repository_file_id,
            rf.path,
            mr.kind,
            mr.specifier,
            mr.is_type_only,
            mr.start_line
        FROM module_references mr
        JOIN repository_files rf ON rf.id = mr.repository_file_id
        WHERE mr.analysis_run_id = $1
          AND mr.specifier IS NOT NULL
        ORDER BY rf.path, mr.ordinal
        `,
        [analysisRunId]
    );

    const stats: DependencyResolutionStats = {
        referencesConsidered: referenceResult.rows.length,
        resolved: 0,
        unresolved: 0,
        external: 0,
        selfReferences: 0,
        edgesCreated: 0,
    };
    const updates: { id: string; resolution: string; resolved_file_id: string | null }[] = [];
    const edges = new Map<string, EdgeAccumulator>();

    for (const reference of referenceResult.rows) {
        const resolution = resolver.resolve(reference.path, reference.specifier);
        const targetFileId =
            resolution.status === 'resolved' ? fileIdByPath.get(resolution.path) ?? null : null;

        stats[resolution.status]++;
        updates.push({ id: reference.id, resolution: resolution.status, resolved_file_id: targetFileId });

        if (!targetFileId) {
            continue;
        }

        if (targetFileId === reference.repository_file_id) {
            stats.selfReferences++;
            continue;
        }

        const key = `${reference.repository_file_id}\u0000${targetFileId}`;
        let edge = edges.get(key);

        if (!edge) {
            edge = {
                sourceFileId: reference.repository_file_id,
                targetFileId,
                referenceKinds: new Set(),
                specifiers: new Set(),
                lines: new Set(),
                referenceCount: 0,
                allTypeOnly: true,
            };
            edges.set(key, edge);
        }

        edge.referenceKinds.add(reference.kind);
        edge.specifiers.add(reference.specifier);
        edge.lines.add(reference.start_line);
        edge.referenceCount++;
        edge.allTypeOnly &&= reference.is_type_only;
    }

    if (updates.length > 0) {
        await client.query(
            `
            UPDATE module_references AS mr
            SET
                resolution = u.resolution::module_resolution,
                resolved_file_id = u.resolved_file_id
            FROM jsonb_to_recordset($1::jsonb) AS u(
                id uuid,
                resolution text,
                resolved_file_id uuid
            )
            WHERE mr.id = u.id
            `,
            [JSON.stringify(updates)]
        );
    }

    if (edges.size > 0) {
        const edgeRows = [...edges.values()].map((edge) => ({
            source_file_id: edge.sourceFileId,
            target_file_id: edge.targetFileId,
            metadata: {
                referenceKinds: [...edge.referenceKinds].sort(),
                specifiers: [...edge.specifiers].sort(),
                lines: [...edge.lines].sort((left, right) => left - right),
                referenceCount: edge.referenceCount,
                typeOnly: edge.allTypeOnly,
            },
        }));

        const insertResult = await client.query(
            `
            INSERT INTO dependency_edges (
                analysis_run_id,
                source_file_id,
                target_file_id,
                kind,
                confidence,
                metadata
            )
            SELECT $1, e.source_file_id, e.target_file_id, 'imports', 1.0, e.metadata
            FROM jsonb_to_recordset($2::jsonb) AS e(
                source_file_id uuid,
                target_file_id uuid,
                metadata jsonb
            )
            `,
            [analysisRunId, JSON.stringify(edgeRows)]
        );

        stats.edgesCreated = insertResult.rowCount ?? edgeRows.length;
    }

    return stats;
}
