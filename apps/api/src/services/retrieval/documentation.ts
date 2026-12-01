import type { PoolClient } from 'pg';
import { DOC_PATH_SQL, GENERATED_PATH_SQL, MAX_INDEXED_CHARS, orQuery, type ChunkHit } from './lexical.js';

/**
 * Documentation retrieval: Markdown, reST and plain-text files (READMEs,
 * docs/, changelogs) in the run, matched with the `english` configuration
 * because stemming suits prose. Ranked and budgeted separately from code,
 * so documentation supports an answer but cannot replace source evidence.
 */

export async function loadDocumentationHits(db: PoolClient, runId: string, terms: readonly string[], limit = 10): Promise<ChunkHit[]> {
    const query = orQuery(terms);
    if (!query) return [];
    const content = `left(c.content, ${MAX_INDEXED_CHARS})`;

    const result = await db.query(
        `
        SELECT c.repository_file_id, rf.path, c.chunk_index, c.start_line, c.end_line,
               ts_rank_cd(v.vec, q.q) AS rank
        FROM code_chunks c
        JOIN repository_files rf ON rf.id = c.repository_file_id
        CROSS JOIN (SELECT to_tsquery('english', $2) AS q) q
        CROSS JOIN LATERAL (SELECT to_tsvector('english', ${content}) AS vec) v
        WHERE c.analysis_run_id = $1
          AND ${DOC_PATH_SQL}
          AND NOT ${GENERATED_PATH_SQL}
          AND v.vec @@ q.q
        ORDER BY rank DESC, rf.path COLLATE "C", c.chunk_index
        LIMIT $3
        `,
        [runId, query, limit]
    );

    return result.rows.map((row) => ({
        fileId: row.repository_file_id,
        path: row.path,
        chunkIndex: row.chunk_index,
        startLine: row.start_line,
        endLine: row.end_line,
        rank: Number(row.rank),
    }));
}
