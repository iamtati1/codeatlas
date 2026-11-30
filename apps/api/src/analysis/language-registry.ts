
import type { LanguageId } from './types.js';

/**
 * File extension → grammar. `.d.ts`, `.d.mts`, and `.d.cts` fall through to
 * their final extension and parse as TypeScript. `.js` files use the
 * JavaScript grammar, which also accepts JSX.
 */
const EXTENSION_LANGUAGES: Readonly<Record<string, LanguageId>> = {
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.jsx': 'javascript',
    '.ts': 'typescript',
    '.mts': 'typescript',
    '.cts': 'typescript',
    '.tsx': 'tsx',
};

/** Directory names whose contents are build output or third-party code. */
const GENERATED_DIRECTORIES = new Set([
    'node_modules',
    'bower_components',
    'dist',
    'coverage',
    '.next',
    '.nuxt',
    '.output',
    '.svelte-kit',
    '.turbo',
    '.yarn',
]);

/** File names such as `app.min.js`, `vendor.bundle.js`, `api.generated.ts`. */
const GENERATED_FILE_PATTERN = /\.(min|bundle|chunk|generated)\.[cm]?[jt]sx?$/i;

export const MINIFIED_MAX_LINE_LENGTH = 10_000;
export const MINIFIED_MIN_CONTENT_LENGTH = 5_000;
export const MINIFIED_AVERAGE_LINE_LENGTH = 500;

export function detectLanguage(path: string): LanguageId | null {
    const fileName = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
    const dotIndex = fileName.lastIndexOf('.');

    if (dotIndex <= 0) {
        return null;
    }

    return EXTENSION_LANGUAGES[fileName.slice(dotIndex)] ?? null;
}

export function isGeneratedPath(path: string): boolean {
    const segments = path.split('/');
    const fileName = segments[segments.length - 1] ?? '';

    if (GENERATED_FILE_PATTERN.test(fileName)) {
        return true;
    }

    return segments
        .slice(0, -1)
        .some((segment) => GENERATED_DIRECTORIES.has(segment));
}

/**
 * Heuristic for minified or machine-generated content: one extremely long
 * line, or a large file whose average line length is far beyond hand-written
 * code.
 */
export function isLikelyMinified(content: string): boolean {
    let lineCount = 0;
    let lineStart = 0;

    while (lineStart <= content.length) {
        let lineEnd = content.indexOf('\n', lineStart);

        if (lineEnd === -1) {
            lineEnd = content.length;
        }

        lineCount++;

        if (lineEnd - lineStart > MINIFIED_MAX_LINE_LENGTH) {
            return true;
        }

        lineStart = lineEnd + 1;
    }

    return (
        content.length >= MINIFIED_MIN_CONTENT_LENGTH &&
        content.length / lineCount > MINIFIED_AVERAGE_LINE_LENGTH
    );
}
