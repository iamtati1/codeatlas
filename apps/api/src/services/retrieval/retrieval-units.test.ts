import { describe, expect, it } from 'vitest';
import { applyBudget, type BudgetedItem } from './budget.js';
import { extractIdentifiers, looksLikeIdentifier, splitIdentifier, termsForText } from './identifiers.js';
import { MAX_QUERY_TERMS, normalizeQuestion, tsqueryTerms } from './query.js';
import { collectCandidates, isTestPath, pathTermsMatched, rankFiles } from './ranking.js';
import { scoreSymbol, type SymbolHit } from './symbols.js';
import { bestMatchingLine, deriveSpans, innermostSymbol, mergeSpans, type SpanSymbol } from './spans.js';
import { assessSufficiency, type Evidence } from './retrieve.js';

describe('identifier splitting', () => {
    it.each([
        ['getUserProfile', ['get', 'user', 'profile']],
        ['UserProfile', ['user', 'profile']],
        ['user_profile', ['user', 'profile']],
        ['user-profile', ['user', 'profile']],
        ['auth.service', ['auth', 'service']],
        ['XMLHttpRequest', ['xml', 'http', 'request']],
        ['parseURL', ['parse', 'url']],
        ['HTTPServer2', ['http', 'server', '2']],
        ['$scope', ['scope']],
    ])('%s → %j', (identifier, parts) => {
        expect(splitIdentifier(identifier)).toEqual(parts);
    });

    it('gives overlapping terms for different spellings, keeping compound originals', () => {
        const camel = termsForText('getUserProfile');
        const pascal = termsForText('UserProfile');
        const snake = termsForText('user_profile');
        expect(camel).toEqual(['get', 'user', 'profile', 'getuserprofile']);
        expect(pascal).toEqual(['user', 'profile', 'userprofile']);
        expect(snake).toEqual(['user', 'profile', 'userprofile']);
        expect(pascal.filter((term) => snake.includes(term))).toEqual(['user', 'profile', 'userprofile']);
    });

    it('recognizes identifiers in prose without treating plain words as identifiers', () => {
        expect(extractIdentifiers('Where is getUserProfile used by auth.service?')).toContain('getUserProfile');
        expect(looksLikeIdentifier('getUserProfile')).toBe(true);
        expect(looksLikeIdentifier('user_profile')).toBe(true);
        expect(looksLikeIdentifier('UserProfile')).toBe(true);
        expect(looksLikeIdentifier('authentication')).toBe(false);
        expect(looksLikeIdentifier('Where')).toBe(false);
    });
});

describe('normalizeQuestion', () => {
    it('drops stop words, keeps specific terms, and adds a pinned set of concept terms', () => {
        const query = normalizeQuestion('How does authentication work in this repository?');
        expect(query.terms[0]).toBe('authentication');
        expect(query.expansions).toEqual(['auth', 'authenticate', 'login', 'session', 'token', 'jwt', 'password', 'credential']);
        expect(query.terms).not.toContain('how');
        expect(query.terms).not.toContain('repository');
    });

    it('puts identifiers first, as written and split', () => {
        const query = normalizeQuestion('Which files call getUserProfile?');
        expect(query.identifiers).toEqual(['getUserProfile']);
        expect(query.terms.slice(0, 3)).toEqual(['getuserprofile', 'user', 'profile']);
    });

    it('bounds the number of terms and has none for a contentless question', () => {
        expect(normalizeQuestion('alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec').terms).toHaveLength(MAX_QUERY_TERMS);
        expect(normalizeQuestion('How does it work?').terms).toEqual([]);
    });

    it('makes tsquery terms safe from query syntax', () => {
        expect(tsqueryTerms(["auth' & !session", 'a', 'jwt|token'])).toEqual(['authsession', 'jwttoken']);
    });
});

describe('symbol scoring', () => {
    const query = normalizeQuestion('How is getUserProfile used for user profile pages?');

    it('scores exact names highest, then fully matched names, then partial matches', () => {
        expect(scoreSymbol('getUserProfile', query)).toMatchObject({ match: 'exact', score: 10 });
        expect(scoreSymbol('UserProfile', query)).toMatchObject({ match: 'full', score: 7 });
        expect(scoreSymbol('renderProfileCard', query)?.match).toBe('partial');
    });

    it('does not match on generic words alone', () => {
        expect(scoreSymbol('getItems', normalizeQuestion('How do we get items?'))).toBeNull();
    });
});

describe('spans', () => {
    const lines = Array.from({ length: 300 }, (_, index) => `line ${index + 1}`);
    const symbols: SpanSymbol[] = [
        { qualifiedName: 'Service', kind: 'class', startLine: 10, endLine: 60 },
        { qualifiedName: 'Service.login', kind: 'method', startLine: 20, endLine: 30 },
        { qualifiedName: 'Service.logout', kind: 'method', startLine: 40, endLine: 45 },
        { qualifiedName: 'huge', kind: 'function', startLine: 100, endLine: 260 },
    ];

    it('uses the whole symbol when it fits, with exact line numbers', () => {
        const [span] = deriveSpans({ lines, symbols, anchors: [{ type: 'symbol', symbol: symbols[1]!, score: 7, reason: 'r' }], terms: [] });
        expect(span).toMatchObject({ startLine: 20, endLine: 30, symbol: 'Service.login', truncated: false });
    });

    it('merges a method into its enclosing class instead of duplicating it', () => {
        const spans = deriveSpans({
            lines,
            symbols,
            anchors: [
                { type: 'symbol', symbol: symbols[0]!, score: 5, reason: 'class' },
                { type: 'symbol', symbol: symbols[1]!, score: 7, reason: 'method' },
            ],
            terms: [],
        });
        expect(spans).toHaveLength(1);
        expect(spans[0]).toMatchObject({ startLine: 10, endLine: 60, score: 7, symbol: 'Service', reasons: ['class', 'method'] });
    });

    it('bounds a large symbol to its first lines and marks it truncated', () => {
        const [span] = deriveSpans({ lines, symbols, anchors: [{ type: 'symbol', symbol: symbols[3]!, score: 5, reason: 'r' }], terms: [] });
        expect(span).toMatchObject({ startLine: 100, endLine: 199, truncated: true });
    });

    it('turns a text match into the innermost enclosing symbol, or a window inside a large one', () => {
        const text = [...lines];
        text[24] = 'const session = authenticate(token);';
        text[149] = 'return authenticate(user);';
        expect(bestMatchingLine(text, 1, 100, ['authenticate'])).toBe(25);
        expect(innermostSymbol(symbols, 25)?.qualifiedName).toBe('Service.login');

        const [inMethod] = deriveSpans({ lines: text, symbols, anchors: [{ type: 'text', startLine: 1, endLine: 100, score: 3, reason: 't' }], terms: ['authenticate'] });
        expect(inMethod).toMatchObject({ startLine: 20, endLine: 30, symbol: 'Service.login' });

        const [inHuge] = deriveSpans({ lines: text, symbols, anchors: [{ type: 'text', startLine: 101, endLine: 200, score: 3, reason: 't' }], terms: ['authenticate'] });
        expect(inHuge).toMatchObject({ startLine: 135, endLine: 165, symbol: null, truncated: true });
    });

    it('falls back to the stored chunk when a file has no symbols', () => {
        const [chunk] = deriveSpans({ lines, symbols: [], anchors: [{ type: 'text', startLine: 101, endLine: 200, score: 2, reason: 't' }], terms: ['x'] });
        expect(chunk).toMatchObject({ startLine: 101, endLine: 200, truncated: false });

        const text = [...lines];
        text[179] = 'needle here';
        const [centred] = deriveSpans({
            lines: text,
            symbols: [],
            anchors: [{ type: 'text', startLine: 101, endLine: 200, score: 2, reason: 't' }],
            terms: ['needle'],
            options: { maxSpanLines: 40, windowRadius: 15, headLines: 30 },
        });
        expect(centred).toMatchObject({ startLine: 160, endLine: 199, truncated: true });
    });

    it('never repeats a line when overlapping spans cannot be merged', () => {
        const merged = mergeSpans(
            [
                { startLine: 1, endLine: 80, score: 2, reasons: ['a'], symbol: null, truncated: false },
                { startLine: 60, endLine: 150, score: 5, reasons: ['b'], symbol: null, truncated: false },
            ],
            100
        );
        expect(merged).toEqual([
            { startLine: 1, endLine: 59, score: 2, reasons: ['a'], symbol: null, truncated: false },
            { startLine: 60, endLine: 150, score: 5, reasons: ['b'], symbol: null, truncated: false },
        ]);
    });
});

describe('ranking', () => {
    const hit = (path: string, overrides: Partial<SymbolHit> = {}): SymbolHit => ({
        fileId: path,
        path,
        name: 'x',
        qualifiedName: 'x',
        kind: 'function',
        startLine: 1,
        endLine: 2,
        match: 'partial',
        matchedTerms: ['session'],
        score: 4,
        ...overrides,
    });

    it('recognizes tests and path terms', () => {
        expect(isTestPath('test/session.test.ts')).toBe(true);
        expect(isTestPath('src/__tests__/a.ts')).toBe(true);
        expect(isTestPath('src/testing.ts')).toBe(false);
        expect(pathTermsMatched('src/auth/sessionStore.ts', ['auth', 'session', 'get'])).toEqual(['auth', 'session']);
    });

    it('ranks deterministically, down-weights tests, and breaks ties by path', () => {
        const terms = ['session'];
        const files = rankFiles(
            collectCandidates([hit('b.ts'), hit('a.ts'), hit('test/a.test.ts', { score: 10, match: 'exact' })], [], [], terms)
        );
        expect(files.map((file) => [file.path, file.score])).toEqual([
            ['test/a.test.ts', 6.6],
            ['a.ts', 5],
            ['b.ts', 5],
        ]);
        expect(rankFiles(collectCandidates([hit('b.ts'), hit('a.ts')], [], [], terms)).map((file) => file.path)).toEqual(['a.ts', 'b.ts']);
    });
});

describe('budget', () => {
    const item = (path: string, score: number, kind: 'code' | 'docs', lines = 10): BudgetedItem => ({
        path,
        fileId: path,
        kind,
        startLine: 1,
        endLine: lines,
        text: Array.from({ length: lines }, (_, index) => `${path} line ${index}`).join('\n'),
        score,
        truncated: false,
    });

    it('fills code first by score, keeps documentation within its own quota, and caps per file', () => {
        const { selected, dropped } = applyBudget(
            [item('docs/a.md', 99, 'docs'), item('docs/b.md', 98, 'docs'), item('docs/c.md', 97, 'docs'), item('a.ts', 5, 'code'), item('b.ts', 9, 'code'), { ...item('b.ts', 8, 'code'), startLine: 20, endLine: 29 }],
            { maxEvidence: 10, maxPerFile: 1, maxChars: 100_000, maxDocs: 2, maxDocChars: 100_000, minTrimLines: 1 }
        );
        expect(selected.map((entry) => entry.path)).toEqual(['b.ts', 'a.ts', 'docs/a.md', 'docs/b.md']);
        expect(dropped).toBe(2);
    });

    it('trims the last excerpt to fit the character budget, or drops it when too little would remain', () => {
        const big = item('big.ts', 5, 'code', 100);
        const limit = big.text.split('\n').slice(0, 30).join('\n').length;
        const { selected, trimmed } = applyBudget([big], { maxEvidence: 5, maxPerFile: 5, maxChars: limit, maxDocs: 0, maxDocChars: 0, minTrimLines: 8 });
        expect(trimmed).toBe(1);
        expect(selected[0]).toMatchObject({ startLine: 1, endLine: 30, truncated: true });
        expect(selected[0]!.text.length).toBeLessThanOrEqual(limit);

        const tiny = applyBudget([big], { maxEvidence: 5, maxPerFile: 5, maxChars: 40, maxDocs: 0, maxDocChars: 0, minTrimLines: 8 });
        expect(tiny).toMatchObject({ selected: [], dropped: 1 });
    });
});

describe('sufficiency word coverage', () => {
    const code = (path: string, text: string, score = 14): Evidence => ({
        key: `${path}#L1-L${text.split('\n').length}`,
        fileId: 'f',
        path,
        kind: 'code',
        startLine: 1,
        endLine: text.split('\n').length,
        text,
        textSha256: 'x',
        fileSha256: 'y',
        score,
        reasons: ['text match'],
        symbol: null,
        truncated: false,
        relation: 'match',
    });
    const assess = (question: string, evidence: Evidence[]) => assessSufficiency(normalizeQuestion(question), evidence);

    it('refuses an off-topic question when only one common word matches the code', () => {
        const result = assess('Who won the football match yesterday?', [
            code('src/retrieval/symbols.ts', 'export function partMatches(name: string, term: string) {\n    return name.match(term);\n}'),
        ]);
        expect(result.sufficient).toBe(false);
        expect(result.reason).toBe("Most of the question's words do not appear in the matching source code: won, football, yesterday.");
    });

    it('refuses when the only match is part of an unrelated identifier', () => {
        const result = assess('How do I bake sourdough bread?', [code('src/components/Breadcrumbs.tsx', 'export function Breadcrumbs() {}')]);
        expect(result.sufficient).toBe(false);
        expect(result.reason).toMatch(/bake, sourdough/);
    });

    it('accepts an on-topic question whose words appear in the code, split from identifiers and stemmed', () => {
        const result = assess('How are ingestion jobs claimed and recovered after a restart?', [
            code(
                'src/services/ingestion-jobs.ts',
                '/** Startup recovery after a restart. */\nexport async function recoverInterruptedJobs() {}\nexport async function claimNextJob() {}'
            ),
        ]);
        expect(result).toEqual({ sufficient: true, reason: '1 matching source excerpt found.' });
    });

    it('leaves short questions to the other rules: one missing word of two is normal', () => {
        expect(assess('How are binary files detected?', [code('src/content.ts', 'export function isBinary(bytes: Uint8Array) {}')]).sufficient).toBe(true);
    });

    it('counts only the asker’s own words, so concept-map expansions cannot rescue an off-topic question', () => {
        const query = normalizeQuestion('How do I parse sourdough bread?');
        expect(query.expansions).toEqual(expect.arrayContaining(['parser', 'parsing']));
        // Only "parse" (via `parser`/`parsing`) matches; sourdough and bread do not.
        const result = assessSufficiency(query, [code('src/parser.ts', 'export function parser(source: string) {\n    return parsing(source);\n}')]);
        expect(result).toEqual({
            sufficient: false,
            reason: "Most of the question's words do not appear in the matching source code: sourdough, bread.",
        });
    });
});
