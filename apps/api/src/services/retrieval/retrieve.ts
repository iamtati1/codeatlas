import type { PoolClient } from 'pg';
import type { ExplorerContext } from '../explorer-queries.js';
import { applyBudget, DEFAULT_BUDGET, orderEvidence, type ContextBudget } from './budget.js';
import { loadDependencyNeighbors } from './dependencies.js';
import { loadDocumentationHits } from './documentation.js';
import { loadCodeTextHits, loadPathHits, type ChunkHit } from './lexical.js';
import { splitIdentifier } from './identifiers.js';
import { normalizeQuestion, type NormalizedQuery } from './query.js';
import { collectCandidates, rankFiles, type RankedFile } from './ranking.js';
import { loadVerifiedSources } from './source.js';
import { DEFAULT_SPAN_OPTIONS, deriveSpans, sha256, spanText, type SpanAnchor, type SpanOptions } from './spans.js';
import { loadFileSymbols, loadSymbolHits } from './symbols.js';

/**
 * Deterministic evidence retrieval for one question against one analysis
 * run. Every query filters on that run; files are read through the
 * explorer's verified reconstruction. No model is involved.
 */

export interface Evidence {
    /** Stable within a result: `path#Lstart-Lend`. */
    key: string;
    fileId: string;
    path: string;
    kind: 'code' | 'docs';
    startLine: number;
    endLine: number;
    text: string;
    /** SHA-256 of `text`, the exact cited lines. */
    textSha256: string;
    /** SHA-256 of the whole file in this run. */
    fileSha256: string;
    score: number;
    reasons: string[];
    symbol: string | null;
    truncated: boolean;
    /** How the file was found: by matching the question, or as a dependency of a match. */
    relation: 'match' | 'imports' | 'imported_by';
}

export interface Sufficiency {
    sufficient: boolean;
    reason: string;
}

export interface RetrievalResult {
    runId: string;
    query: NormalizedQuery;
    evidence: Evidence[];
    sufficiency: Sufficiency;
    stats: {
        candidateFiles: number;
        selectedFiles: number;
        expandedFiles: number;
        dropped: number;
        trimmed: number;
        /** Files skipped because their content was unavailable or failed verification. */
        unavailable: { path: string; problem: string }[];
    };
}

export const RETRIEVAL_LIMITS = {
    maxFiles: 6,
    expandFromTopFiles: 2,
    neighborsPerFile: 2,
    maxExpandedFiles: 3,
    maxDocFiles: 2,
    minTopScore: 4,
    /** Questions with at least this many distinct words of their own get the word-coverage check. */
    coverageMinWords: 3,
    /** …and are refused when no more than this many of those words appear in the matching source. */
    coverageMaxMatchedToRefuse: 1,
} as const;

const DOC_SPAN_OPTIONS: SpanOptions = { maxSpanLines: 40, windowRadius: 15, headLines: 30 };
const EXPANSION_WEIGHT = 0.35;
const round = (value: number) => Math.round(value * 100) / 100;

/** Deterministic sufficiency rules. Passing them does not mean an answer will be correct. */
export function assessSufficiency(query: NormalizedQuery, evidence: readonly Evidence[]): Sufficiency {
    if (query.terms.length === 0) {
        return { sufficient: false, reason: 'The question has no searchable terms. Name a feature, file, function or behavior.' };
    }
    const direct = evidence.filter((item) => item.kind === 'code' && item.relation === 'match');
    if (direct.length === 0) {
        return {
            sufficient: false,
            reason: evidence.length > 0
                ? 'Only documentation matched the question; no source code did.'
                : `No source code in this snapshot matched: ${query.terms.slice(0, 8).join(', ')}.`,
        };
    }
    const top = Math.max(...direct.map((item) => item.score));
    if (top < RETRIEVAL_LIMITS.minTopScore) {
        return { sufficient: false, reason: 'The source matches were too weak to answer from.' };
    }
    const words = questionWords(query);
    if (words.length >= RETRIEVAL_LIMITS.coverageMinWords) {
        const codeWords = wordsInEvidence(direct);
        const matched = words.filter((word) => appearsIn(word, codeWords));
        if (matched.length <= RETRIEVAL_LIMITS.coverageMaxMatchedToRefuse) {
            const missing = words.filter((word) => !matched.includes(word));
            return {
                sufficient: false,
                reason: `Most of the question's words do not appear in the matching source code: ${missing.slice(0, 8).join(', ')}.`,
            };
        }
    }
    return { sufficient: true, reason: `${direct.length} matching source excerpt${direct.length === 1 ? '' : 's'} found.` };
}

/*
 * Word coverage. A single common word ("match", "bread" in `Breadcrumbs`)
 * can find source that scores well, even for an off-topic question. Measured
 * on a 237-file repository, on-topic questions of three or more words had at
 * least two of them in the matching source; off-topic ones that slipped
 * through had at most one. The check is deliberately loose (prefix matching,
 * light suffix stripping) so it only refuses questions the code barely
 * touches; it cannot tell an off-topic question whose words do appear.
 */
const COVERAGE_SUFFIXES = ['ations', 'ation', 'ings', 'ing', 'ies', 'ed', 'es', 's'];

function coverageStem(word: string): string {
    for (const suffix of COVERAGE_SUFFIXES) {
        if (word.length > suffix.length + 2 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
    }
    return word;
}

/** The asker's own distinct words: concept-map expansions excluded, plural and singular counted once. */
function questionWords(query: NormalizedQuery): string[] {
    const expansions = new Set(query.expansions);
    const words: string[] = [];
    const stems = new Set<string>();
    for (const term of query.terms) {
        if (expansions.has(term)) continue;
        const stem = coverageStem(term);
        if (stems.has(stem)) continue;
        stems.add(stem);
        words.push(term);
    }
    return words;
}

/** Lower-case words in the evidence text and paths, with identifiers split (`claimNextJob` → claim, next, job). */
function wordsInEvidence(evidence: readonly Evidence[]): Set<string> {
    const words = new Set<string>();
    for (const item of evidence) {
        for (const token of `${item.path}\n${item.text}`.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []) {
            const parts = splitIdentifier(token);
            for (const part of parts) words.add(part);
            if (parts.length > 1) words.add(parts.join(''));
        }
    }
    return words;
}

function appearsIn(word: string, codeWords: ReadonlySet<string>): boolean {
    const stem = coverageStem(word);
    if (codeWords.has(word) || codeWords.has(stem)) return true;
    if (stem.length < 4) return false;
    for (const codeWord of codeWords) if (codeWord.startsWith(stem)) return true;
    return false;
}

function anchorsForRankedFile(file: RankedFile): SpanAnchor[] {
    const anchors: SpanAnchor[] = [];
    for (const hit of file.symbolHits) {
        anchors.push({ type: 'symbol', symbol: hit, score: hit.score, reason: `symbol ${hit.match}: ${hit.qualifiedName}` });
    }
    const maxRank = Math.max(0, ...file.chunkHits.map((hit) => hit.rank));
    for (const hit of file.chunkHits) {
        anchors.push({
            type: 'text',
            startLine: hit.startLine,
            endLine: hit.endLine,
            score: round(maxRank > 0 ? (5 * hit.rank) / maxRank : 1),
            reason: 'text match',
        });
    }
    if (anchors.length === 0 && file.pathTerms.length > 0) {
        anchors.push({ type: 'head', score: 2, reason: `path match: ${file.pathTerms.join(', ')}` });
    }
    return anchors;
}

export async function retrieveEvidence(
    db: PoolClient,
    context: ExplorerContext,
    question: string,
    budget: ContextBudget = DEFAULT_BUDGET
): Promise<RetrievalResult> {
    const runId = context.snapshot.runId;
    const query = normalizeQuestion(question);
    const empty = (unavailable: RetrievalResult['stats']['unavailable'] = []): RetrievalResult => ({
        runId,
        query,
        evidence: [],
        sufficiency: assessSufficiency(query, []),
        stats: { candidateFiles: 0, selectedFiles: 0, expandedFiles: 0, dropped: 0, trimmed: 0, unavailable },
    });
    if (query.terms.length === 0) return empty();

    const symbolHits = await loadSymbolHits(db, runId, query);
    const codeHits = await loadCodeTextHits(db, runId, query.terms);
    const pathHits = await loadPathHits(db, runId, query.terms);
    const docHits = await loadDocumentationHits(db, runId, query.terms);

    const ranked = rankFiles(collectCandidates(symbolHits, codeHits, pathHits, query.terms));
    const selected = ranked.slice(0, RETRIEVAL_LIMITS.maxFiles);
    const selectedIds = new Set(selected.map((file) => file.fileId));

    // One dependency hop from the strongest matches, runtime edges first.
    const seeds = selected.slice(0, RETRIEVAL_LIMITS.expandFromTopFiles);
    const neighbors = (await loadDependencyNeighbors(db, runId, seeds.map((file) => file.fileId), RETRIEVAL_LIMITS.neighborsPerFile))
        .filter((neighbor) => !selectedIds.has(neighbor.fileId))
        .filter((neighbor, index, all) => all.findIndex((other) => other.fileId === neighbor.fileId) === index)
        .slice(0, RETRIEVAL_LIMITS.maxExpandedFiles);

    const docFiles = new Map<string, ChunkHit[]>();
    for (const hit of docHits) {
        if (!docFiles.has(hit.fileId) && docFiles.size >= RETRIEVAL_LIMITS.maxDocFiles) continue;
        docFiles.set(hit.fileId, [...(docFiles.get(hit.fileId) ?? []), hit]);
    }

    const fileIds = [...selectedIds, ...neighbors.map((neighbor) => neighbor.fileId), ...docFiles.keys()];
    const sources = await loadVerifiedSources(db, runId, fileIds);
    const symbolsByFile = await loadFileSymbols(db, runId, [...selectedIds, ...neighbors.map((neighbor) => neighbor.fileId)]);

    const drafts: Evidence[] = [];
    const unavailable: RetrievalResult['stats']['unavailable'] = [];
    const addSpans = (
        fileId: string,
        kind: Evidence['kind'],
        relation: Evidence['relation'],
        anchors: SpanAnchor[],
        baseScore: number,
        options: SpanOptions
    ) => {
        const source = sources.get(fileId);
        if (!source) return;
        if (!source.ok) {
            if (!unavailable.some((entry) => entry.path === source.path)) unavailable.push({ path: source.path, problem: source.problem });
            return;
        }
        const spans = deriveSpans({
            lines: source.lines,
            symbols: kind === 'code' ? symbolsByFile.get(fileId) ?? [] : [],
            anchors,
            terms: query.terms,
            options,
        });
        for (const span of spans) {
            const text = spanText(source.lines, span);
            drafts.push({
                key: `${source.path}#L${span.startLine}-L${span.endLine}`,
                fileId,
                path: source.path,
                kind,
                startLine: span.startLine,
                endLine: span.endLine,
                text,
                textSha256: sha256(text),
                fileSha256: source.fileSha256,
                score: round(baseScore + span.score),
                reasons: span.reasons,
                symbol: span.symbol,
                truncated: span.truncated,
                relation,
            });
        }
    };

    for (const file of selected) {
        addSpans(file.fileId, 'code', 'match', anchorsForRankedFile(file), file.score, DEFAULT_SPAN_OPTIONS);
    }
    for (const neighbor of neighbors) {
        const seed = selected.find((file) => file.fileId === neighbor.seedFileId)!;
        const anchor: SpanAnchor =
            neighbor.relation === 'imports'
                ? { type: 'named', names: neighbor.names, score: 1, reason: `imported by ${seed.path}` }
                : { type: 'text', startLine: 1, endLine: Number.MAX_SAFE_INTEGER, score: 1, reason: `imports ${seed.path}`, terms: neighbor.names.map((name) => name.toLowerCase()) };
        addSpans(neighbor.fileId, 'code', neighbor.relation, [anchor], round(seed.score * EXPANSION_WEIGHT), DEFAULT_SPAN_OPTIONS);
    }
    for (const [fileId, hits] of docFiles) {
        const maxRank = Math.max(...hits.map((hit) => hit.rank));
        const anchors: SpanAnchor[] = hits.map((hit) => ({
            type: 'text',
            startLine: hit.startLine,
            endLine: hit.endLine,
            score: round(maxRank > 0 ? (4 * hit.rank) / maxRank : 1),
            reason: 'documentation match',
        }));
        addSpans(fileId, 'docs', 'match', anchors, 0, DOC_SPAN_OPTIONS);
    }

    const { selected: kept, dropped, trimmed } = applyBudget(drafts, budget);
    // Budgeting can trim an excerpt, so key and hash are recomputed from the final text.
    const evidence = orderEvidence(kept).map((item) => ({
        ...item,
        key: `${item.path}#L${item.startLine}-L${item.endLine}`,
        textSha256: sha256(item.text),
    }));

    return {
        runId,
        query,
        evidence,
        sufficiency: assessSufficiency(query, evidence),
        stats: {
            candidateFiles: ranked.length,
            selectedFiles: selected.length,
            expandedFiles: neighbors.length,
            dropped,
            trimmed,
            unavailable,
        },
    };
}
