import type { PoolClient } from 'pg';
import { escapeLikePattern } from '../explorer-paths.js';
import { splitIdentifier } from './identifiers.js';
import { GENERIC_CODE_WORDS, type NormalizedQuery } from './query.js';
import type { SpanSymbol } from './spans.js';

/**
 * Symbol retrieval over one run's `symbols` table (the same data as the
 * Phase 2 symbol search), scored by how much of the symbol's name the
 * question covers.
 */

export interface SymbolHit extends SpanSymbol {
    fileId: string;
    path: string;
    name: string | null;
    /**
     * exact: the question names this identifier (getUserProfile);
     * full: every part of the name matched (registerUser for "user registration");
     * word: the name is a plain word of the question (Task for "task");
     * partial: some parts matched.
     */
    match: 'exact' | 'full' | 'word' | 'partial';
    matchedTerms: string[];
    score: number;
}

const MAX_SYMBOL_ROWS = 300;

/** A name part matches a term when equal, or by a conservative shared prefix (submit ~ submitted). */
function partMatches(part: string, term: string): boolean {
    if (part === term) return true;
    return (part.length >= 5 && term.startsWith(part)) || (term.length >= 5 && part.startsWith(term));
}

export function scoreSymbol(
    name: string,
    query: Pick<NormalizedQuery, 'terms' | 'identifiers' | 'expansions'>
): Omit<SymbolHit, keyof SpanSymbol | 'fileId' | 'path' | 'name'> | null {
    const lower = name.toLowerCase();
    const parts = splitIdentifier(name);
    const expansions = new Set(query.expansions);
    const direct = query.terms.filter((term) => !expansions.has(term));
    const identifiers = new Set(query.identifiers.flatMap((identifier) => [identifier.toLowerCase(), splitIdentifier(identifier).join('')]));

    if (identifiers.has(lower)) {
        return { match: 'exact', matchedTerms: [lower], score: 10 };
    }

    const matched = (terms: readonly string[]) =>
        [...new Set(terms.filter((term) => parts.some((part) => partMatches(part, term))))];
    const directMatches = matched(direct);
    const expansionMatches = matched(query.expansions).filter((term) => !directMatches.includes(term));
    const matchedTerms = [...directMatches, ...expansionMatches].sort();
    const specificDirect = directMatches.filter((term) => !GENERIC_CODE_WORDS.has(term));
    const specificExpansion = expansionMatches.filter((term) => !GENERIC_CODE_WORDS.has(term));
    if (specificDirect.length + specificExpansion.length === 0) return null;

    const partsCovered = parts.filter((part) => matchedTerms.some((term) => partMatches(part, term))).length;
    if (parts.length >= 2 && partsCovered === parts.length && specificDirect.length > 0) {
        return { match: 'full', matchedTerms, score: 7 };
    }
    if (parts.length === 1 && specificDirect.length > 0 && lower.length >= 3) {
        return { match: 'word', matchedTerms, score: 5 };
    }
    // Partial: direct terms count fully, concept-map terms half.
    const coverage = (specificDirect.length + 0.5 * specificExpansion.length) / parts.length;
    return { match: 'partial', matchedTerms, score: Math.round((1 + 4 * Math.min(1, coverage)) * 100) / 100 };
}

export async function loadSymbolHits(db: PoolClient, runId: string, query: NormalizedQuery): Promise<SymbolHit[]> {
    const exact = [...new Set([...query.identifiers.map((identifier) => identifier.toLowerCase()), ...query.terms])];
    const patterns = query.terms
        .filter((term) => term.length >= 4 && !GENERIC_CODE_WORDS.has(term))
        .map((term) => `%${escapeLikePattern(term)}%`);
    if (exact.length === 0 && patterns.length === 0) return [];

    const result = await db.query(
        `
        SELECT s.repository_file_id, rf.path, s.name, s.qualified_name, s.kind::text AS kind, s.start_line, s.end_line
        FROM symbols s
        JOIN repository_files rf ON rf.id = s.repository_file_id
        WHERE s.analysis_run_id = $1
          AND (lower(coalesce(s.name, '')) = ANY ($2::text[]) OR lower(s.qualified_name) LIKE ANY ($3::text[]))
        ORDER BY rf.path COLLATE "C", s.start_line, s.start_column
        LIMIT $4
        `,
        [runId, exact, patterns, MAX_SYMBOL_ROWS]
    );

    const hits: SymbolHit[] = [];
    for (const row of result.rows) {
        const scored = scoreSymbol(row.name ?? row.qualified_name.split('.').pop(), query);
        if (!scored) continue;
        hits.push({
            fileId: row.repository_file_id,
            path: row.path,
            name: row.name,
            qualifiedName: row.qualified_name,
            kind: row.kind,
            startLine: row.start_line,
            endLine: row.end_line,
            ...scored,
        });
    }
    return hits;
}

/** Every symbol of the given files in the run, for span derivation. */
export async function loadFileSymbols(db: PoolClient, runId: string, fileIds: readonly string[]): Promise<Map<string, SpanSymbol[]>> {
    const byFile = new Map<string, SpanSymbol[]>();
    if (fileIds.length === 0) return byFile;

    const result = await db.query(
        `
        SELECT repository_file_id, qualified_name, kind::text AS kind, start_line, end_line
        FROM symbols
        WHERE analysis_run_id = $1 AND repository_file_id = ANY ($2::uuid[])
        ORDER BY start_line, start_column
        `,
        [runId, fileIds]
    );
    for (const row of result.rows) {
        const list = byFile.get(row.repository_file_id) ?? [];
        list.push({ qualifiedName: row.qualified_name, kind: row.kind, startLine: row.start_line, endLine: row.end_line });
        byFile.set(row.repository_file_id, list);
    }
    return byFile;
}
