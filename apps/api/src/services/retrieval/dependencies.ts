import type { PoolClient } from 'pg';
import { RUN_EDGES } from '../dependency-queries.js';

/**
 * One-hop dependency expansion over the run's file-level edges (Phase 3
 * data). For each seed file it returns the files it imports and the files
 * that import it, with the imported names, so spans can show the imported
 * symbol (for imports) or where the names are used (for importers).
 * Runtime edges sort before type-only ones; external packages never appear
 * because they have no edges.
 */

export interface DependencyNeighbor {
    seedFileId: string;
    fileId: string;
    path: string;
    relation: 'imports' | 'imported_by';
    typeOnly: boolean;
    /** Names imported across the edge, as written in the importer. */
    names: string[];
}

export async function loadDependencyNeighbors(
    db: PoolClient,
    runId: string,
    seedFileIds: readonly string[],
    limitPerSeed: number
): Promise<DependencyNeighbor[]> {
    if (seedFileIds.length === 0) return [];

    const edges = await db.query(
        `
        SELECT e.source_file_id, e.target_file_id, s.path AS source_path, t.path AS target_path,
               coalesce(e.metadata->>'typeOnly', '') = 'true' AS type_only
        FROM dependency_edges e
        JOIN repository_files s ON s.id = e.source_file_id
        JOIN repository_files t ON t.id = e.target_file_id
        WHERE ${RUN_EDGES}
          AND (e.source_file_id = ANY ($2::uuid[]) OR e.target_file_id = ANY ($2::uuid[]))
        `,
        [runId, seedFileIds]
    );

    const bindings = await db.query(
        `
        SELECT repository_file_id, resolved_file_id, bindings
        FROM module_references
        WHERE analysis_run_id = $1 AND resolution = 'resolved'
          AND (repository_file_id = ANY ($2::uuid[]) OR resolved_file_id = ANY ($2::uuid[]))
        `,
        [runId, seedFileIds]
    );
    const namesByEdge = new Map<string, Set<string>>();
    for (const row of bindings.rows) {
        const key = `${row.repository_file_id}>${row.resolved_file_id}`;
        const names = namesByEdge.get(key) ?? new Set<string>();
        for (const binding of (row.bindings ?? []) as { name?: string; alias?: string }[]) {
            if (binding.name && binding.name !== '*' && binding.name !== 'default') names.add(binding.name);
            if (binding.alias && binding.alias !== binding.name) names.add(binding.alias);
        }
        namesByEdge.set(key, names);
    }

    const neighbors: DependencyNeighbor[] = [];
    for (const seed of seedFileIds) {
        const forSeed: DependencyNeighbor[] = [];
        for (const row of edges.rows) {
            const names = [...(namesByEdge.get(`${row.source_file_id}>${row.target_file_id}`) ?? [])].sort();
            if (row.source_file_id === seed && row.target_file_id !== seed) {
                forSeed.push({ seedFileId: seed, fileId: row.target_file_id, path: row.target_path, relation: 'imports', typeOnly: row.type_only, names });
            } else if (row.target_file_id === seed && row.source_file_id !== seed) {
                forSeed.push({ seedFileId: seed, fileId: row.source_file_id, path: row.source_path, relation: 'imported_by', typeOnly: row.type_only, names });
            }
        }
        forSeed.sort(
            (left, right) =>
                Number(left.typeOnly) - Number(right.typeOnly) ||
                (left.relation === right.relation ? 0 : left.relation === 'imports' ? -1 : 1) ||
                (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
        );
        neighbors.push(...forSeed.slice(0, limitPerSeed));
    }
    return neighbors;
}
