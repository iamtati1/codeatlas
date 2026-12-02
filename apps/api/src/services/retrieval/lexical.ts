import type { PoolClient } from 'pg';
import { sqlIdentifierSplit } from './identifiers.js';
import { tsqueryTerms } from './query.js';

/**
 * Full-text and path retrieval over one analysis run.
 *
 * Code: chunks of files the analyzer analyzed (JavaScript/TypeScript),
 * indexed on the fly with the `simple` configuration over the text plus its
 * identifier-split form, so `getUserProfile` matches "user" and "profile".
 *
 * Documentation retrieval lives in documentation.ts.
 *
 * Generated, vendored and minified files are excluded. Everything is scoped
 * to `analysis_run_id = runId`, so results never mix runs.
 *
 * There is no full-text index: vectors are computed per query, bounded by
 * the statement timeout. That is fast for the repositories measured so far
 * and unmeasured for large ones (see docs/ASSISTANT.md).
 */

export interface ChunkHit {
    fileId: string;
    path: string;
    chunkIndex: number;
    startLine: number;
    endLine: number;
    rank: number;
}

export interface PathHit {
    fileId: string;
    path: string;
}

/** Text indexed per chunk; long minified lines beyond this are ignored. */
export const MAX_INDEXED_CHARS = 200_000;

export const GENERATED_PATH_SQL = `(rf.path ~ '(^|/)(node_modules|bower_components|dist|build|coverage|vendor|\\.next|\\.nuxt|\\.output|\\.svelte-kit|\\.turbo|\\.yarn)/')`;
export const DOC_PATH_SQL = `(rf.path ~* '\\.(md|mdx|markdown|rst|txt|adoc)$' OR rf.path ~* '(^|/)(readme|changelog|contributing|license|authors)$')`;

export function orQuery(terms: readonly string[]): string | null {
    const safe = tsqueryTerms(terms);
    return safe.length === 0 ? null : safe.join(' | ');
}

export async function loadCodeTextHits(db: PoolClient, runId: string, terms: readonly string[], limit = 40): Promise<ChunkHit[]> {
    const query = orQuery(terms);
    if (!query) return [];
    const content = `left(c.content, ${MAX_INDEXED_CHARS})`;
    // Cheap pre-filter. Every term is [a-z0-9]+ and the 'simple' configuration
    // does no stemming, so a chunk whose vector matches a term contains that
    // term as a case-insensitive substring. Skipping chunks without any term
    // avoids building their vectors (the expensive part) and cannot change
    // the result. (Not valid for the stemmed 'english' documentation search.)
    const substrings = tsqueryTerms(terms).map((term) => `%${term}%`);

    const result = await db.query(
        `
        SELECT c.repository_file_id, rf.path, c.chunk_index, c.start_line, c.end_line,
               ts_rank_cd(v.vec, q.q) AS rank
        FROM code_chunks c
        JOIN repository_files rf ON rf.id = c.repository_file_id
        JOIN file_analyses fa
          ON fa.repository_file_id = c.repository_file_id AND fa.analysis_run_id = c.analysis_run_id
         AND fa.status = 'analyzed'
        CROSS JOIN (SELECT to_tsquery('simple', $2) AS q) q
        CROSS JOIN LATERAL (
            SELECT to_tsvector('simple', ${content} || ' ' || ${sqlIdentifierSplit(content)}) AS vec
        ) v
        WHERE c.analysis_run_id = $1
          AND NOT ${GENERATED_PATH_SQL}
          AND lower(${content}) LIKE ANY ($4::text[])
          AND v.vec @@ q.q
        ORDER BY rank DESC, rf.path COLLATE "C", c.chunk_index
        LIMIT $3
        `,
        [runId, query, limit, substrings]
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

/** Analyzed files whose path contains one of the terms; segment matching happens in ranking. */
export async function loadPathHits(db: PoolClient, runId: string, terms: readonly string[], limit = 200): Promise<PathHit[]> {
    const patterns = tsqueryTerms(terms)
        .filter((term) => term.length >= 3)
        .map((term) => `%${term}%`);
    if (patterns.length === 0) return [];

    const result = await db.query(
        `
        SELECT rf.id, rf.path
        FROM file_analyses fa
        JOIN repository_files rf ON rf.id = fa.repository_file_id
        WHERE fa.analysis_run_id = $1 AND fa.status = 'analyzed'
          AND lower(rf.path) LIKE ANY ($2::text[])
          AND NOT ${GENERATED_PATH_SQL}
        ORDER BY rf.path COLLATE "C"
        LIMIT $3
        `,
        [runId, patterns, limit]
    );
    return result.rows.map((row) => ({ fileId: row.id, path: row.path }));
}
