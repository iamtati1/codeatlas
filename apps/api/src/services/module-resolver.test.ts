
import { describe, expect, it } from 'vitest';
import { createModuleResolver } from './module-resolver.js';

const resolver = createModuleResolver([
    'src/index.ts',
    'src/app.ts',
    'src/util.js',
    'src/util.ts',
    'src/legacy.js',
    'src/component.tsx',
    'src/component.jsx',
    'src/types.d.ts',
    'src/data.json',
    'src/styles.css',
    'src/lib/index.ts',
    'src/lib/helpers.ts',
    'src/js/index.js',
    'src/js/a.js',
    'src/js/b.mjs',
    'src/esm/mod.mts',
    'src/esm/mod.mjs',
    'src/plain',
    'README.md',
    'index.js',
]);

function resolve(importer: string, specifier: string) {
    return resolver.resolve(importer, specifier);
}

describe('createModuleResolver', () => {
    it('resolves exact relative paths', () => {
        expect(resolve('src/app.ts', './styles.css')).toEqual({ status: 'resolved', path: 'src/styles.css' });
        expect(resolve('src/app.ts', './data.json')).toEqual({ status: 'resolved', path: 'src/data.json' });
        expect(resolve('src/lib/helpers.ts', '../app.ts')).toEqual({ status: 'resolved', path: 'src/app.ts' });
        expect(resolve('src/app.ts', './plain')).toEqual({ status: 'resolved', path: 'src/plain' });
    });

    it('probes extensions for extensionless imports, TypeScript first for TS importers', () => {
        expect(resolve('src/app.ts', './util')).toEqual({ status: 'resolved', path: 'src/util.ts' });
        expect(resolve('src/app.ts', './component')).toEqual({ status: 'resolved', path: 'src/component.tsx' });
        expect(resolve('src/app.ts', './types')).toEqual({ status: 'resolved', path: 'src/types.d.ts' });
        expect(resolve('src/app.ts', './legacy')).toEqual({ status: 'resolved', path: 'src/legacy.js' });
    });

    it('probes JavaScript extensions first for JS importers', () => {
        expect(resolve('src/legacy.js', './util')).toEqual({ status: 'resolved', path: 'src/util.js' });
        expect(resolve('src/js/a.js', './b')).toEqual({ status: 'resolved', path: 'src/js/b.mjs' });
        expect(resolve('src/js/a.js', '../app')).toEqual({ status: 'resolved', path: 'src/app.ts' });
    });

    it('maps TypeScript ESM output extensions back to sources', () => {
        expect(resolve('src/app.ts', './lib/helpers.js')).toEqual({ status: 'resolved', path: 'src/lib/helpers.ts' });
    });

    it('prefers the TypeScript source over an existing output file for TypeScript importers', () => {
        // Both util.ts and util.js exist (e.g. committed build output).
        expect(resolve('src/app.ts', './util.js')).toEqual({ status: 'resolved', path: 'src/util.ts' });
        // Both mod.mts and mod.mjs exist.
        expect(resolve('src/app.ts', './esm/mod.mjs')).toEqual({ status: 'resolved', path: 'src/esm/mod.mts' });
        // Both component.tsx and component.jsx exist.
        expect(resolve('src/app.ts', './component.jsx')).toEqual({ status: 'resolved', path: 'src/component.tsx' });
        expect(resolve('src/component.tsx', './util.js')).toEqual({ status: 'resolved', path: 'src/util.ts' });
    });

    it('falls back to the exact JavaScript path when no TypeScript source exists', () => {
        expect(resolve('src/app.ts', './legacy.js')).toEqual({ status: 'resolved', path: 'src/legacy.js' });
        expect(resolve('src/app.ts', './js/b.mjs')).toEqual({ status: 'resolved', path: 'src/js/b.mjs' });
    });

    it('keeps the exact JavaScript path first for JavaScript importers', () => {
        expect(resolve('src/legacy.js', './util.js')).toEqual({ status: 'resolved', path: 'src/util.js' });
        expect(resolve('src/legacy.js', './esm/mod.mjs')).toEqual({ status: 'resolved', path: 'src/esm/mod.mjs' });
        expect(resolve('src/legacy.js', './component.jsx')).toEqual({ status: 'resolved', path: 'src/component.jsx' });
        // With no exact match, a JavaScript importer still finds the TypeScript source.
        expect(resolve('src/legacy.js', './lib/helpers.js')).toEqual({ status: 'resolved', path: 'src/lib/helpers.ts' });
    });

    it('resolves directory imports to index files', () => {
        expect(resolve('src/app.ts', './lib')).toEqual({ status: 'resolved', path: 'src/lib/index.ts' });
        expect(resolve('src/app.ts', './lib/')).toEqual({ status: 'resolved', path: 'src/lib/index.ts' });
        expect(resolve('src/lib/helpers.ts', '.')).toEqual({ status: 'resolved', path: 'src/lib/index.ts' });
        expect(resolve('src/lib/helpers.ts', '..')).toEqual({ status: 'resolved', path: 'src/index.ts' });
        expect(resolve('src/app.ts', './js')).toEqual({ status: 'resolved', path: 'src/js/index.js' });
        expect(resolve('src/index.ts', '..')).toEqual({ status: 'resolved', path: 'index.js' });
    });

    it('reports bare specifiers as external without looking them up', () => {
        for (const specifier of ['react', '@scope/pkg/sub', 'node:fs', 'fs', '#internal', '@/alias', '~/alias', 'src/app']) {
            expect(resolve('src/app.ts', specifier)).toEqual({ status: 'external' });
        }
    });

    it('reports missing relative targets, absolute paths, and root escapes as unresolved', () => {
        expect(resolve('src/app.ts', './missing')).toEqual({ status: 'unresolved' });
        expect(resolve('src/app.ts', './styles.css?inline')).toEqual({ status: 'unresolved' });
        expect(resolve('src/app.ts', '/src/app')).toEqual({ status: 'unresolved' });
        expect(resolve('src/app.ts', '../../outside')).toEqual({ status: 'unresolved' });
        expect(resolve('src/app.ts', '')).toEqual({ status: 'unresolved' });
    });

    it('is case-sensitive and normalises redundant segments', () => {
        expect(resolve('src/app.ts', './Util')).toEqual({ status: 'unresolved' });
        expect(resolve('src/app.ts', './lib/../util')).toEqual({ status: 'resolved', path: 'src/util.ts' });
        expect(resolve('src/app.ts', './/lib//helpers')).toEqual({ status: 'resolved', path: 'src/lib/helpers.ts' });
    });

    it('resolves both directions of a circular import', () => {
        const circular = createModuleResolver(['a.ts', 'b.ts']);

        expect(circular.resolve('a.ts', './b')).toEqual({ status: 'resolved', path: 'b.ts' });
        expect(circular.resolve('b.ts', './a')).toEqual({ status: 'resolved', path: 'a.ts' });
    });
});
