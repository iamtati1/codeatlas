import { compareBytes } from '../dependency-graph.js';
import { termsForText } from './identifiers.js';
import type { ChunkHit, PathHit } from './lexical.js';
import { GENERIC_CODE_WORDS } from './query.js';
import type { SymbolHit } from './symbols.js';

/**
 * Deterministic file ranking from symbol, full-text and path signals.
 *
 *   score = best symbol match (exact 10, every name part 7, partial 2–6)
 *         + full-text strength (0–6, relative to the best chunk in the query)
 *         + path segments matched (3 each, at most 6)
 *         + distinct question terms matched (1 each, at most 4)
 *   × 0.6 for tests, specs and fixtures (useful, but rarely the answer)
 *
 * Ties break by path in byte order, so the same data always ranks the same.
 */

export interface FileCandidate {
    fileId: string;
    path: string;
    symbolHits: SymbolHit[];
    chunkHits: ChunkHit[];
    pathTerms: string[];
}

export interface RankedFile extends FileCandidate {
    score: number;
    matchedTerms: string[];
    isTest: boolean;
}

const TEST_PATH = /(^|\/)(test|tests|__tests__|spec|specs|e2e|fixtures?|__mocks__|mocks?)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;

export function isTestPath(path: string): boolean {
    return TEST_PATH.test(path);
}

/** Question terms that appear as identifier parts of the path (`src/auth/session.ts` → auth, session). */
export function pathTermsMatched(path: string, terms: readonly string[]): string[] {
    const parts = new Set(termsForText(path.replace(/\.[^./]+$/, '')));
    return terms.filter((term) => parts.has(term) && !GENERIC_CODE_WORDS.has(term));
}

const round = (value: number) => Math.round(value * 100) / 100;

export function collectCandidates(
    symbolHits: readonly SymbolHit[],
    chunkHits: readonly ChunkHit[],
    pathHits: readonly PathHit[],
    terms: readonly string[]
): FileCandidate[] {
    const byFile = new Map<string, FileCandidate>();
    const candidate = (fileId: string, path: string) => {
        let found = byFile.get(fileId);
        if (!found) {
            found = { fileId, path, symbolHits: [], chunkHits: [], pathTerms: pathTermsMatched(path, terms) };
            byFile.set(fileId, found);
        }
        return found;
    };
    for (const hit of symbolHits) candidate(hit.fileId, hit.path).symbolHits.push(hit);
    for (const hit of chunkHits) candidate(hit.fileId, hit.path).chunkHits.push(hit);
    for (const hit of pathHits) {
        if (pathTermsMatched(hit.path, terms).length > 0) candidate(hit.fileId, hit.path);
    }
    return [...byFile.values()];
}

export function rankFiles(candidates: readonly FileCandidate[]): RankedFile[] {
    const maxRank = Math.max(0, ...candidates.flatMap((candidate) => candidate.chunkHits.map((hit) => hit.rank)));

    return candidates
        .map((candidate) => {
            const symbolScore = Math.max(0, ...candidate.symbolHits.map((hit) => hit.score));
            const chunkScore =
                candidate.chunkHits.length > 0 && maxRank > 0 ? (6 * Math.max(...candidate.chunkHits.map((hit) => hit.rank))) / maxRank : 0;
            const pathScore = Math.min(6, 3 * candidate.pathTerms.length);
            const matchedTerms = [...new Set([...candidate.symbolHits.flatMap((hit) => hit.matchedTerms), ...candidate.pathTerms])].sort();
            const bonus = Math.min(4, matchedTerms.length);
            const isTest = isTestPath(candidate.path);
            const score = round((symbolScore + chunkScore + pathScore + bonus) * (isTest ? 0.6 : 1));
            return { ...candidate, score, matchedTerms, isTest };
        })
        .filter((file) => file.score > 0)
        .sort((left, right) => right.score - left.score || compareBytes(left.path, right.path));
}
