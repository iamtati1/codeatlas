import type { PoolClient } from 'pg';
import { classifyFile, type FileStatus } from '../explorer-queries.js';
import { reconstructSource } from '../source-content.js';

/**
 * Loads and verifies the full text of selected files for one run, using the
 * explorer's exact reconstruction and SHA-256/size check. Files whose
 * content is unavailable (binary, oversized, not in the snapshot) or fails
 * verification are reported, never returned as evidence.
 *
 * Verification compares against `repository_files`, which holds the current
 * file version. For the latest run that always matches; for an older pinned
 * run, files changed since then fail verification and are excluded.
 */

export type VerifiedSource =
    | { ok: true; fileId: string; path: string; fileSha256: string; lines: string[] }
    | { ok: false; fileId: string; path: string; problem: string; status: FileStatus };

export async function loadVerifiedSources(db: PoolClient, runId: string, fileIds: readonly string[]): Promise<Map<string, VerifiedSource>> {
    const sources = new Map<string, VerifiedSource>();
    if (fileIds.length === 0) return sources;

    const files = await db.query(
        `
        SELECT rf.id, rf.path, rf.size_bytes, rf.is_binary, rf.content_sha256, fa.status AS analysis_status,
               EXISTS (SELECT 1 FROM code_chunks c WHERE c.repository_file_id = rf.id AND c.analysis_run_id = $1) AS has_chunks
        FROM repository_files rf
        LEFT JOIN file_analyses fa ON fa.repository_file_id = rf.id AND fa.analysis_run_id = $1
        WHERE rf.id = ANY ($2::uuid[])
        `,
        [runId, fileIds]
    );
    const chunks = await db.query(
        `
        SELECT repository_file_id, chunk_index, content
        FROM code_chunks
        WHERE analysis_run_id = $1 AND repository_file_id = ANY ($2::uuid[])
        `,
        [runId, fileIds]
    );
    const chunksByFile = new Map<string, { chunkIndex: number; content: string }[]>();
    for (const row of chunks.rows) {
        const list = chunksByFile.get(row.repository_file_id) ?? [];
        list.push({ chunkIndex: row.chunk_index, content: row.content });
        chunksByFile.set(row.repository_file_id, list);
    }

    for (const file of files.rows) {
        const status = classifyFile(file);
        if (status === 'binary' || status === 'oversized' || status === 'not_in_snapshot' || status === 'empty') {
            sources.set(file.id, { ok: false, fileId: file.id, path: file.path, problem: `content ${status.replace('_', ' ')}`, status });
            continue;
        }
        const rebuilt = reconstructSource(chunksByFile.get(file.id) ?? [], {
            sha256: file.content_sha256,
            sizeBytes: Number(file.size_bytes),
        });
        sources.set(
            file.id,
            rebuilt.ok
                ? { ok: true, fileId: file.id, path: file.path, fileSha256: file.content_sha256, lines: rebuilt.content.split('\n') }
                : { ok: false, fileId: file.id, path: file.path, problem: `failed verification (${rebuilt.problem})`, status }
        );
    }
    return sources;
}
