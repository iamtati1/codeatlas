
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tree } from 'web-tree-sitter';
import {
    createSourceAnalyzer,
    DEFAULT_PARSE_TIMEOUT_MS,
    MAX_SYMBOLS_PER_FILE,
} from './analyze-file.js';
import type { LanguageSupport } from './language-support.js';
import { analyzeSource } from './test-support/analyze.js';
import { generateTypeScriptModule } from './test-support/generate-source.js';
import { SYMBOL_KINDS } from './types.js';
import { ANALYSIS_COMPONENT_VERSIONS, ANALYZER_VERSION } from './version.js';

describe('createSourceAnalyzer', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('skips unsupported, generated, empty, and minified files without parsing', async () => {
        const analyzer = createSourceAnalyzer();
        // Any parse produces a Tree that withTree deletes; no deletes means no parses.
        const treeDeleteSpy = vi.spyOn(Tree.prototype, 'delete');

        try {
            await expect(
                analyzer.analyze({ path: 'README.md', content: '# Title' })
            ).resolves.toEqual({ status: 'skipped', reason: 'unsupported_language', language: null });

            await expect(
                analyzer.analyze({ path: 'node_modules/pkg/index.js', content: 'export {}' })
            ).resolves.toEqual({ status: 'skipped', reason: 'generated_path', language: 'javascript' });

            await expect(
                analyzer.analyze({ path: 'public/app.min.js', content: 'export {}' })
            ).resolves.toEqual({ status: 'skipped', reason: 'generated_path', language: 'javascript' });

            await expect(
                analyzer.analyze({ path: 'src/empty.ts', content: ' \n\t\n' })
            ).resolves.toEqual({ status: 'skipped', reason: 'empty', language: 'typescript' });

            await expect(
                analyzer.analyze({ path: 'src/bom-only.ts', content: '﻿\r\n' })
            ).resolves.toEqual({ status: 'skipped', reason: 'empty', language: 'typescript' });

            await expect(
                analyzer.analyze({
                    path: 'src/vendor-inline.js',
                    content: `var a=${'1+'.repeat(6_000)}1;`,
                })
            ).resolves.toEqual({ status: 'skipped', reason: 'minified', language: 'javascript' });

            expect(treeDeleteSpy).not.toHaveBeenCalled();
        } finally {
            analyzer.dispose();
        }
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
        'rejects parseTimeoutMs %s at construction',
        (parseTimeoutMs) => {
            expect(() => createSourceAnalyzer({ parseTimeoutMs })).toThrow(RangeError);
        }
    );

    it.each([0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY])(
        'rejects maxSymbolsPerFile %s at construction',
        (maxSymbolsPerFile) => {
            expect(() => createSourceAnalyzer({ maxSymbolsPerFile })).toThrow(RangeError);
        }
    );

    it('accepts a symbol limit of one', async () => {
        const analyzer = createSourceAnalyzer({ maxSymbolsPerFile: 1 });

        try {
            const analysis = await analyzeSource(
                analyzer,
                'src/two.ts',
                'function a() {}\nfunction b() {}\n'
            );

            expect(analysis.symbols.map((symbol) => symbol.qualifiedName)).toEqual(['a']);
            expect(analysis.diagnostics.limitHit).toBe('max_symbols');
        } finally {
            analyzer.dispose();
        }
    });

    it(`stops at ${MAX_SYMBOLS_PER_FILE} symbols and reports the limit`, async () => {
        const analyzer = createSourceAnalyzer();
        const content = Array.from(
            { length: MAX_SYMBOLS_PER_FILE + 250 },
            (_, index) => `export function f${index}() {}`
        ).join('\n');

        try {
            const analysis = await analyzeSource(analyzer, 'src/many.ts', content);

            expect(analysis.symbols).toHaveLength(MAX_SYMBOLS_PER_FILE);
            expect(analysis.symbols.at(-1)?.qualifiedName).toBe(`f${MAX_SYMBOLS_PER_FILE - 1}`);
            expect(analysis.diagnostics.limitHit).toBe('max_symbols');
        } finally {
            analyzer.dispose();
        }
    });

    it('does not report the limit when a file has exactly the maximum', async () => {
        const analyzer = createSourceAnalyzer({ maxSymbolsPerFile: 3 });

        try {
            const analysis = await analyzeSource(
                analyzer,
                'src/three.ts',
                'function a() {}\nfunction b() {}\nfunction c() {}\n'
            );

            expect(analysis.symbols).toHaveLength(3);
            expect(analysis.diagnostics.limitHit).toBeNull();
        } finally {
            analyzer.dispose();
        }
    });

    it('returns timed_out when parsing exceeds the budget', async () => {
        let time = 0;
        const analyzer = createSourceAnalyzer({
            parseTimeoutMs: 100,
            now: () => (time += 25),
        });

        try {
            const result = await analyzer.analyze({
                path: 'src/slow.ts',
                content: generateTypeScriptModule(200_000),
            });

            expect(result).toMatchObject({ status: 'timed_out', language: 'typescript' });
        } finally {
            analyzer.dispose();
        }
    });

    it('isolates extractor failures and still releases the tree', async () => {
        const deleteSpy = vi.spyOn(Tree.prototype, 'delete');
        const failingSupport: LanguageSupport = {
            id: 'failing',
            languages: ['typescript'],
            extract: () => {
                throw new Error('unexpected node shape');
            },
        };
        const analyzer = createSourceAnalyzer({ languageSupports: [failingSupport] });

        try {
            await expect(
                analyzer.analyze({ path: 'src/a.ts', content: 'let a = 1;' })
            ).resolves.toEqual({
                status: 'failed',
                language: 'typescript',
                error: 'unexpected node shape',
            });
            expect(deleteSpy).toHaveBeenCalledTimes(1);

            // Languages without a registered support are treated as unsupported.
            await expect(
                analyzer.analyze({ path: 'src/a.js', content: 'let a = 1;' })
            ).resolves.toMatchObject({ status: 'skipped', reason: 'unsupported_language' });
        } finally {
            analyzer.dispose();
        }
    });

    it('returns diagnostics instead of throwing for severely broken input', async () => {
        const analyzer = createSourceAnalyzer();

        try {
            const analysis = await analyzeSource(
                analyzer,
                'src/garbage.ts',
                // Spread over many lines so the minified-file heuristic does not skip it.
                '}}}} class ((( export function ok() {} <<< interface {{{\n' + ')\n'.repeat(5_000)
            );

            expect(analysis.diagnostics.hasSyntaxErrors).toBe(true);
            expect(analysis.diagnostics.errorNodeCount + analysis.diagnostics.missingNodeCount)
                .toBeGreaterThan(0);
        } finally {
            analyzer.dispose();
        }
    });

    it('analyzes deeply nested input without overflowing the stack', async () => {
        const analyzer = createSourceAnalyzer();
        const depth = 5_000;

        try {
            const analysis = await analyzeSource(
                analyzer,
                'src/deep.ts',
                `export const deep = ${'[\n'.repeat(depth)}${']\n'.repeat(depth)};\n`
            );

            expect(analysis.symbols.map((symbol) => symbol.qualifiedName)).toEqual(['deep']);
        } finally {
            analyzer.dispose();
        }
    });

    it('analyzes a representative 1 MB TypeScript file within budget', async () => {
        const analyzer = createSourceAnalyzer();
        const content = generateTypeScriptModule(1_000_000);

        expect(Buffer.byteLength(content)).toBeGreaterThanOrEqual(1_000_000);

        try {
            // Warm the grammar load so the measurement covers analysis only.
            await analyzer.analyze({ path: 'src/warm.ts', content: 'let a = 1;' });

            const startedAt = performance.now();
            const analysis = await analyzeSource(analyzer, 'src/large.ts', content);
            const elapsed = performance.now() - startedAt;

            expect(analysis.diagnostics.hasSyntaxErrors).toBe(false);
            expect(analysis.symbols.length).toBeGreaterThan(1_000);
            // Measured locally at ~120-150 ms parse and ~200 ms total; the
            // bounds leave headroom for slower CI machines while still
            // catching order-of-magnitude regressions.
            expect(analysis.diagnostics.parseMs).toBeLessThan(DEFAULT_PARSE_TIMEOUT_MS / 2);
            expect(elapsed).toBeLessThan(DEFAULT_PARSE_TIMEOUT_MS);
        } finally {
            analyzer.dispose();
        }
    });

    it('analyzes this project\'s own analysis source without errors', async () => {
        const analyzer = createSourceAnalyzer();
        const path = 'src/analysis/parser-runtime.ts';
        const content = await readFile(new URL('./parser-runtime.ts', import.meta.url), 'utf8');

        try {
            const analysis = await analyzeSource(analyzer, path, content);
            const names = analysis.symbols.map((symbol) => symbol.qualifiedName);

            expect(analysis.diagnostics.hasSyntaxErrors).toBe(false);
            expect(names).toEqual(
                expect.arrayContaining([
                    'ParseOptions',
                    'ParseOutcome',
                    'initializeParserRuntime',
                    'ParserRuntime',
                    'ParserRuntime.withTree',
                    'ParserRuntime.dispose',
                    'ParserRuntime.getParser',
                ])
            );
            expect(analysis.moduleReferences.map((reference) => reference.specifier)).toEqual([
                'node:perf_hooks',
                'web-tree-sitter',
                './grammars.js',
                './types.js',
            ]);
        } finally {
            analyzer.dispose();
        }
    });
});

describe('analysis contracts', () => {
    it('keeps SymbolKind in sync with the PostgreSQL symbol_kind enum', async () => {
        const migration = await readFile(
            new URL('../../../../db/migrations/001_initial_schema.sql', import.meta.url),
            'utf8'
        );
        const match = migration.match(/CREATE TYPE symbol_kind AS ENUM \(([^)]*)\)/);

        expect(match).not.toBeNull();

        const databaseKinds = match![1]!
            .split(',')
            .map((value) => value.trim().replace(/^'|'$/g, ''));

        expect([...SYMBOL_KINDS]).toEqual(databaseKinds);
    });

    it('derives the analyzer version from the grammar lockfile', async () => {
        const lock = JSON.parse(
            await readFile(new URL('../../grammars/grammars.lock.json', import.meta.url), 'utf8')
        ) as {
            runtime: { package: string; version: string };
            grammars: Record<string, { package: string; version: string }>;
        };

        expect(ANALYSIS_COMPONENT_VERSIONS).toEqual({
            runtime: `${lock.runtime.package}@${lock.runtime.version}`,
            javascript: `${lock.grammars.javascript!.package}@${lock.grammars.javascript!.version}`,
            typescript: `${lock.grammars.typescript!.package}@${lock.grammars.typescript!.version}`,
        });
        // TSX ships in the TypeScript grammar package, so it shares its version.
        expect(lock.grammars.tsx).toMatchObject({
            package: lock.grammars.typescript!.package,
            version: lock.grammars.typescript!.version,
        });

        const analyzer = createSourceAnalyzer();

        expect(analyzer.version).toBe(ANALYZER_VERSION);
        analyzer.dispose();
    });
});
