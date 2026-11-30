
import { describe, expect, it } from 'vitest';
import {
    detectLanguage,
    isGeneratedPath,
    isLikelyMinified,
    MINIFIED_MAX_LINE_LENGTH,
    MINIFIED_MIN_CONTENT_LENGTH,
} from './language-registry.js';
import { MAX_SIGNATURE_LENGTH, normalizeSignature } from './source-range.js';

describe('detectLanguage', () => {
    it.each([
        ['src/index.js', 'javascript'],
        ['src/index.mjs', 'javascript'],
        ['src/index.cjs', 'javascript'],
        ['src/App.jsx', 'javascript'],
        ['src/index.ts', 'typescript'],
        ['src/index.mts', 'typescript'],
        ['src/index.cts', 'typescript'],
        ['types/global.d.ts', 'typescript'],
        ['src/App.tsx', 'tsx'],
        ['SRC/UPPER.TS', 'typescript'],
    ])('%s → %s', (path, language) => {
        expect(detectLanguage(path)).toBe(language);
    });

    it.each(['README.md', 'src/style.css', 'Makefile', '.eslintrc', 'src/data.json', 'src/main.py'])(
        'returns null for %s',
        (path) => {
            expect(detectLanguage(path)).toBeNull();
        }
    );
});

describe('isGeneratedPath', () => {
    it.each([
        'node_modules/react/index.js',
        'packages/web/node_modules/x/a.ts',
        'dist/index.js',
        'coverage/lcov-report/prettify.js',
        '.next/server/app.js',
        'public/jquery.min.js',
        'assets/app.bundle.js',
        'static/123.chunk.mjs',
        'src/api.generated.ts',
    ])('treats %s as generated', (path) => {
        expect(isGeneratedPath(path)).toBe(true);
    });

    it.each([
        'src/index.ts',
        'src/dist-utils.ts',
        'src/build/config.ts',
        'src/minimal.js',
        'apps/api/src/services/chunker.ts',
    ])('treats %s as source', (path) => {
        expect(isGeneratedPath(path)).toBe(false);
    });
});

describe('isLikelyMinified', () => {
    it('detects one very long line', () => {
        expect(isLikelyMinified(`var a=${'x'.repeat(MINIFIED_MAX_LINE_LENGTH)};`)).toBe(true);
    });

    it('detects a large file with a very high average line length', () => {
        const line = `${'a'.repeat(900)}\n`;
        expect(isLikelyMinified(line.repeat(10))).toBe(true);
    });

    it('applies the documented thresholds exactly', () => {
        // One line of exactly MINIFIED_MAX_LINE_LENGTH is allowed when the
        // file is otherwise ordinary; one character more is minified.
        const ordinaryTail = 'let x = 1;\n'.repeat(2_000);

        expect(isLikelyMinified(`${'a'.repeat(MINIFIED_MAX_LINE_LENGTH)}\n${ordinaryTail}`)).toBe(false);
        expect(isLikelyMinified(`${'a'.repeat(MINIFIED_MAX_LINE_LENGTH + 1)}\n${ordinaryTail}`)).toBe(true);

        // The average-line-length rule only applies from MINIFIED_MIN_CONTENT_LENGTH characters.
        expect(isLikelyMinified('a'.repeat(MINIFIED_MIN_CONTENT_LENGTH - 1))).toBe(false);
        expect(isLikelyMinified('a'.repeat(MINIFIED_MIN_CONTENT_LENGTH))).toBe(true);
    });

    it('accepts ordinary source', () => {
        const source = 'export function add(a: number, b: number): number {\n    return a + b;\n}\n';
        expect(isLikelyMinified(source.repeat(500))).toBe(false);
    });
});

describe('normalizeSignature', () => {
    it('collapses whitespace and trims trailing separators', () => {
        expect(normalizeSignature('  const   value\n   =  ')).toBe('const value');
        expect(normalizeSignature('function f(a: string): void;')).toBe('function f(a: string): void');
    });

    it('returns null for empty text', () => {
        expect(normalizeSignature(' \n ')).toBeNull();
    });

    it('truncates to the maximum length without splitting a surrogate pair', () => {
        const prefix = 'a'.repeat(MAX_SIGNATURE_LENGTH - 2);
        const signature = normalizeSignature(`${prefix}😀😀😀`)!;

        expect(signature.length).toBeLessThanOrEqual(MAX_SIGNATURE_LENGTH);
        expect(signature.endsWith('…')).toBe(true);
        expect(signature.at(-2)).toBe('a');
    });
});
