
import { posix } from 'node:path';

/**
 * Deterministic, file-system-free module resolution against the set of
 * paths in a repository snapshot. Supported rules are documented in
 * docs/ANALYSIS.md ("Dependency resolution"); anything else is reported as
 * unresolved or external rather than guessed.
 */
export type ModuleResolution =
    | { status: 'resolved'; path: string }
    | { status: 'unresolved' }
    | { status: 'external' };

export interface ModuleResolver {
    resolve(importerPath: string, specifier: string): ModuleResolution;
}

const TYPESCRIPT_PROBE_EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.json'];

const JAVASCRIPT_PROBE_EXTENSIONS = [
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.ts',
    '.tsx',
    '.d.ts',
    '.json',
];

/**
 * TypeScript ESM convention: `import './a.js'` refers to `a.ts` (or `a.tsx`,
 * or a declaration file) when the source is TypeScript.
 */
const TYPESCRIPT_SOURCE_FOR_OUTPUT_EXTENSION: Readonly<Record<string, readonly string[]>> = {
    '.js': ['.ts', '.tsx', '.d.ts'],
    '.jsx': ['.tsx'],
    '.mjs': ['.mts', '.d.mts'],
    '.cjs': ['.cts', '.d.cts'],
};

const TYPESCRIPT_IMPORTER = /\.(?:[cm]?ts|tsx)$/i;

export function createModuleResolver(repositoryPaths: Iterable<string>): ModuleResolver {
    const paths = new Set(repositoryPaths);

    return {
        resolve(importerPath, specifier) {
            if (!isRelativeSpecifier(specifier)) {
                // `/abs` is a file-system path, not a repository path; bare
                // specifiers are packages, built-ins, or unsupported aliases.
                return specifier.startsWith('/') || specifier.length === 0
                    ? { status: 'unresolved' }
                    : { status: 'external' };
            }

            const joined = posix.normalize(
                posix.join(posix.dirname(importerPath), specifier)
            );

            if (joined === '..' || joined.startsWith('../')) {
                return { status: 'unresolved' };
            }

            const isDirectoryOnly = specifier.endsWith('/') || specifier === '.' || specifier === '..';
            const base = joined === '.' ? '' : joined.replace(/\/$/, '');
            const isTypeScriptImporter = TYPESCRIPT_IMPORTER.test(importerPath);
            const extensions = isTypeScriptImporter
                ? TYPESCRIPT_PROBE_EXTENSIONS
                : JAVASCRIPT_PROBE_EXTENSIONS;

            for (const candidate of candidatePaths(
                base,
                isDirectoryOnly,
                extensions,
                isTypeScriptImporter
            )) {
                if (paths.has(candidate)) {
                    return { status: 'resolved', path: candidate };
                }
            }

            return { status: 'unresolved' };
        },
    };
}

export function isRelativeSpecifier(specifier: string): boolean {
    return (
        specifier === '.' ||
        specifier === '..' ||
        specifier.startsWith('./') ||
        specifier.startsWith('../')
    );
}

/**
 * Candidate repository paths in priority order.
 *
 * For `./x.js` (and `.jsx`/`.mjs`/`.cjs`), a TypeScript importer means the
 * TypeScript source, as `tsc` does: `x.ts`, `x.tsx`, `x.d.ts` come before an
 * exact `x.js`, which remains the fallback. JavaScript importers keep the
 * exact path first.
 */
function candidatePaths(
    base: string,
    isDirectoryOnly: boolean,
    extensions: readonly string[],
    preferTypeScriptSources: boolean
): string[] {
    const candidates: string[] = [];

    if (!isDirectoryOnly && base.length > 0) {
        const outputExtension = posix.extname(base);
        const sourceExtensions = TYPESCRIPT_SOURCE_FOR_OUTPUT_EXTENSION[outputExtension] ?? [];
        const stem = base.slice(0, base.length - outputExtension.length);
        const typeScriptSources = sourceExtensions.map((extension) => stem + extension);

        if (preferTypeScriptSources) {
            candidates.push(...typeScriptSources, base);
        } else {
            candidates.push(base, ...typeScriptSources);
        }

        candidates.push(...extensions.map((extension) => base + extension));
    }

    const indexBase = base.length > 0 ? `${base}/index` : 'index';
    candidates.push(...extensions.map((extension) => indexBase + extension));

    return candidates;
}
