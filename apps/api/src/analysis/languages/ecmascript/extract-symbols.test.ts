
import { afterAll, describe, expect, it } from 'vitest';
import { createSourceAnalyzer } from '../../analyze-file.js';
import { MAX_SIGNATURE_LENGTH } from '../../source-range.js';
import { analyzeSource, findSymbol, symbolTable } from '../../test-support/analyze.js';

const analyzer = createSourceAnalyzer();

afterAll(() => {
    analyzer.dispose();
});

function analyzeTs(content: string) {
    return analyzeSource(analyzer, 'src/example.ts', content);
}

function analyzeJs(content: string) {
    return analyzeSource(analyzer, 'src/example.js', content);
}

describe('ECMAScript symbol extraction', () => {
    it('names anonymous default exports "default"', async () => {
        const functionExport = await analyzeJs('export default function () {}\n');
        const arrowExport = await analyzeJs('export default () => 1;\n');
        const classExport = await analyzeTs('export default class {}\n');

        expect(symbolTable(functionExport)).toEqual([['default', 'function', 1, 1, 'default']]);
        expect(symbolTable(arrowExport)).toEqual([['default', 'function', 1, 1, 'default']]);
        expect(symbolTable(classExport)).toEqual([['default', 'class', 1, 1, 'default']]);
    });

    it('keeps the declared name of named default exports', async () => {
        const analysis = await analyzeTs('export default async function* stream() {}\n');

        expect(findSymbol(analysis, 'stream')).toMatchObject({
            exportType: 'default',
            modifiers: ['async', 'generator'],
        });
    });

    it('extracts each variable in a declaration, including destructured bindings', async () => {
        const analysis = await analyzeTs(
            'export const a = 1, b = () => 2;\nlet { c, d: [e], ...rest } = source;\nvar f;\n'
        );

        expect(symbolTable(analysis)).toEqual([
            ['a', 'variable', 1, 1, 'named'],
            ['b', 'function', 1, 1, 'named'],
            ['c', 'variable', 2, 2, 'none'],
            ['e', 'variable', 2, 2, 'none'],
            ['rest', 'variable', 2, 2, 'none'],
            ['f', 'variable', 3, 3, 'none'],
        ]);
        expect(findSymbol(analysis, 'a')).toMatchObject({
            signature: 'const a',
            modifiers: ['const'],
            range: { startLine: 1, startColumn: 13 },
        });
        expect(findSymbol(analysis, 'f').modifiers).toEqual(['var']);
    });

    it('treats class expressions assigned to variables as classes', async () => {
        const analysis = await analyzeTs('const Model = class extends Base {\n    save() {}\n};\n');

        expect(symbolTable(analysis)).toEqual([
            ['Model', 'class', 1, 3, 'none'],
            ['Model.save', 'method', 2, 2, 'none'],
        ]);
        expect(findSymbol(analysis, 'Model').signature).toBe('const Model = class extends Base');
    });

    it('qualifies nested namespaces and private and static members', async () => {
        const analysis = await analyzeTs(
            [
                'namespace Outer.Inner {',
                '    export class Store {',
                '        static create() {}',
                '        #secret() {}',
                '        protected override load(): void {}',
                '    }',
                '}',
                '',
            ].join('\n')
        );

        expect(symbolTable(analysis)).toEqual([
            ['Outer.Inner', 'module', 1, 7, 'none'],
            ['Outer.Inner.Store', 'class', 2, 6, 'named'],
            ['Outer.Inner.Store.create', 'method', 3, 3, 'none'],
            ['Outer.Inner.Store.#secret', 'method', 4, 4, 'none'],
            ['Outer.Inner.Store.load', 'method', 5, 5, 'none'],
        ]);
        expect(findSymbol(analysis, 'Outer.Inner.Store.create').modifiers).toEqual(['static']);
        expect(findSymbol(analysis, 'Outer.Inner.Store.load').modifiers).toEqual([
            'protected',
            'override',
        ]);
    });

    it('marks const enums and skips plain class fields', async () => {
        const analysis = await analyzeTs(
            'const enum Flag { On, Off }\nclass Box { size = 1; readonly label: string; }\n'
        );

        expect(symbolTable(analysis)).toEqual([
            ['Flag', 'enum', 1, 1, 'none'],
            ['Box', 'class', 2, 2, 'none'],
        ]);
        expect(findSymbol(analysis, 'Flag').modifiers).toEqual(['const']);
    });

    it('does not emit declarations inside function bodies but counts them', async () => {
        const analysis = await analyzeTs(
            [
                'export function outer() {',
                '    function inner() {}',
                '    class Local {}',
                '    const notCounted = () => 1;',
                '}',
                'const handler = () => {',
                '    function nested() {}',
                '};',
                '',
            ].join('\n')
        );

        expect(analysis.symbols.map((symbol) => symbol.qualifiedName)).toEqual([
            'outer',
            'handler',
        ]);
        expect(analysis.diagnostics.skippedLocalDeclarations).toBe(3);
    });

    it('excludes decorators from signatures but includes them in the range', async () => {
        const analysis = await analyzeTs(
            '@Component({ selector: "x" })\nexport class Widget {\n    @Input() render(): void {}\n}\n'
        );

        expect(findSymbol(analysis, 'Widget')).toMatchObject({
            signature: 'class Widget',
            range: { startLine: 2, endLine: 4 },
        });
        expect(findSymbol(analysis, 'Widget.render')).toMatchObject({
            signature: 'render(): void',
            range: { startLine: 3, endLine: 3 },
        });
    });

    it('collapses whitespace and bounds signature length', async () => {
        const parameters = Array.from({ length: 200 }, (_, index) => `p${index}: string`).join(',\n    ');
        const analysis = await analyzeTs(`function wide(\n    ${parameters}\n) {}\n`);
        const signature = findSymbol(analysis, 'wide').signature!;

        expect(signature.length).toBe(MAX_SIGNATURE_LENGTH);
        expect(signature.endsWith('…')).toBe(true);
        expect(signature).not.toMatch(/\s{2,}|\n/);
        expect(signature.startsWith('function wide( p0: string, p1: string')).toBe(true);
    });

    it('keeps the full text of short type aliases as the signature', async () => {
        const analysis = await analyzeTs('type Pair<A, B> =\n    | [A, B]\n    | null;\n');

        expect(findSymbol(analysis, 'Pair')).toMatchObject({
            signature: 'type Pair<A, B> = | [A, B] | null',
            range: { startLine: 1, endLine: 3 },
        });
    });
});

describe('source locations', () => {
    it('uses 1-based lines and UTF-16 columns with Unicode content', async () => {
        const declaration = 'function after() {}';
        const source = `const é = "😀"; ${declaration}\n`;
        const analysis = await analyzeTs(source);

        // The emoji is two UTF-16 code units, so JavaScript string indexes
        // must line up with the reported columns.
        const startColumn = source.indexOf(declaration);

        expect(startColumn).toBe(16);
        expect(findSymbol(analysis, 'after').range).toEqual({
            startLine: 1,
            endLine: 1,
            startColumn,
            endColumn: startColumn + declaration.length,
        });
    });

    it('counts lines consistently with CRLF line endings and a BOM', async () => {
        const analysis = await analyzeTs('﻿function a() {}\r\n\r\nfunction b() {\r\n}\r\n');

        expect(symbolTable(analysis)).toEqual([
            ['a', 'function', 1, 1, 'none'],
            ['b', 'function', 3, 4, 'none'],
        ]);
        expect(findSymbol(analysis, 'b').signature).toBe('function b()');
    });
});

describe('module references', () => {
    it('extracts every import form', async () => {
        const analysis = await analyzeTs(
            [
                'import d, { e as ee, type F } from "./d";',
                'import * as all from "pkg";',
                'import type T from "./types";',
                'import "./side-effect";',
                'import { "kebab-name" as kebab } from "m";',
                'import legacy = require("legacy");',
                '',
            ].join('\n')
        );

        expect(analysis.moduleReferences).toEqual([
            {
                kind: 'import',
                specifier: './d',
                isTypeOnly: false,
                bindings: [
                    { name: 'default', alias: 'd', isTypeOnly: false },
                    { name: 'e', alias: 'ee', isTypeOnly: false },
                    { name: 'F', alias: 'F', isTypeOnly: true },
                ],
                range: { startLine: 1, endLine: 1, startColumn: 0, endColumn: 41 },
            },
            expect.objectContaining({
                kind: 'import',
                specifier: 'pkg',
                bindings: [{ name: '*', alias: 'all', isTypeOnly: false }],
            }),
            expect.objectContaining({
                kind: 'import',
                specifier: './types',
                isTypeOnly: true,
                bindings: [{ name: 'default', alias: 'T', isTypeOnly: true }],
            }),
            expect.objectContaining({ kind: 'import', specifier: './side-effect', bindings: [] }),
            expect.objectContaining({
                kind: 'import',
                specifier: 'm',
                bindings: [{ name: 'kebab-name', alias: 'kebab', isTypeOnly: false }],
            }),
            expect.objectContaining({
                kind: 'require',
                specifier: 'legacy',
                bindings: [{ name: '*', alias: 'legacy', isTypeOnly: false }],
            }),
        ]);
    });

    it('extracts every export form that is not a declaration', async () => {
        const analysis = await analyzeTs(
            [
                'export { a, b as c };',
                'export { x as y } from "./x";',
                'export type { T } from "./t";',
                'export * from "./all";',
                'export * as ns from "./ns";',
                'export default config;',
                'export = legacy;',
                'export as namespace UMDGlobal;',
                '',
            ].join('\n')
        );

        expect(
            analysis.moduleReferences.map((reference) => ({
                kind: reference.kind,
                specifier: reference.specifier,
                isTypeOnly: reference.isTypeOnly,
                bindings: reference.bindings.map(({ name, alias }) => `${name}→${alias}`),
                line: reference.range.startLine,
            }))
        ).toEqual([
            { kind: 'export', specifier: null, isTypeOnly: false, bindings: ['a→a', 'b→c'], line: 1 },
            { kind: 'reexport', specifier: './x', isTypeOnly: false, bindings: ['x→y'], line: 2 },
            { kind: 'reexport', specifier: './t', isTypeOnly: true, bindings: ['T→T'], line: 3 },
            { kind: 'export_all', specifier: './all', isTypeOnly: false, bindings: [], line: 4 },
            { kind: 'reexport', specifier: './ns', isTypeOnly: false, bindings: ['*→ns'], line: 5 },
            { kind: 'export', specifier: null, isTypeOnly: false, bindings: ['config→default'], line: 6 },
            { kind: 'export', specifier: null, isTypeOnly: false, bindings: ['legacy→export='], line: 7 },
        ]);
        expect(analysis.symbols).toEqual([]);
    });

    it('reports exported declarations through exportType, not module references', async () => {
        const analysis = await analyzeTs('export function a() {}\nexport default interface B {}\n');

        expect(analysis.moduleReferences).toEqual([]);
        expect(symbolTable(analysis)).toEqual([
            ['a', 'function', 1, 1, 'named'],
            ['B', 'interface', 2, 2, 'default'],
        ]);
    });

    it('finds require and dynamic import calls anywhere, and records non-literal specifiers as null', async () => {
        const analysis = await analyzeJs(
            [
                'async function load(name) {',
                '    const plugin = require(`./plugins/${name}`);',
                '    const { a, b: renamed } = require("lib");',
                '    return import("./lazy.js");',
                '}',
                'require.resolve("not-a-require-call");',
                '',
            ].join('\n')
        );

        expect(
            analysis.moduleReferences.map((reference) => [
                reference.kind,
                reference.specifier,
                reference.range.startLine,
                reference.bindings.map(({ name, alias }) => `${name}→${alias}`),
            ])
        ).toEqual([
            ['require', null, 2, ['*→plugin']],
            ['require', 'lib', 3, ['a→a', 'b→renamed']],
            ['dynamic_import', './lazy.js', 4, []],
        ]);
    });
});

describe('string literal decoding', () => {
    it('decodes escape sequences in module specifiers', async () => {
        const analysis = await analyzeJs(
            [
                'import a from "./a\\x2fb\\u{63}";',
                "const fs = require('\\u0066s');",
                'const lazy = import(`./lazy\\u002Ejs`);',
                'import b from "./line\\',
                'break";',
                "import c from './quote\\'s';",
                '',
            ].join('\n')
        );

        expect(analysis.moduleReferences.map((reference) => reference.specifier)).toEqual([
            './a/bc',
            'fs',
            './lazy.js',
            './linebreak',
            "./quote's",
        ]);
    });

    it('decodes string names in import and export specifiers', async () => {
        const analysis = await analyzeTs(
            'import { "a\\u002db" as ab } from "m";\nexport { ab as "x\\x2dy" };\n'
        );

        expect(analysis.moduleReferences.map((reference) => reference.bindings)).toEqual([
            [{ name: 'a-b', alias: 'ab', isTypeOnly: false }],
            [{ name: 'ab', alias: 'x-y', isTypeOnly: false }],
        ]);
    });

    it('uses decoded literal names for string and computed-string members', async () => {
        const analysis = await analyzeTs(
            [
                'class Routes {',
                "    'get\\x2dall'() {}",
                '    ["computed"]() {}',
                '    [`template`]() {}',
                '    [Symbol.iterator]() {}',
                '    [dynamicKey]() {}',
                '}',
                "const api = { 'quoted-key': () => 1 };",
                '',
            ].join('\n')
        );

        expect(analysis.symbols.map((symbol) => symbol.qualifiedName)).toEqual([
            'Routes',
            'Routes.get-all',
            'Routes.computed',
            'Routes.template',
            'Routes.[Symbol.iterator]',
            'Routes.[dynamicKey]',
            'api',
            'api.quoted-key',
        ]);
    });

    it('keeps ambient module names quoted and decoded', async () => {
        const analysis = await analyzeSource(
            analyzer,
            'types/env.d.ts',
            "declare module 'virtual\\x3aenv' {}\n"
        );

        expect(analysis.symbols.map((symbol) => symbol.qualifiedName)).toEqual([
            '"virtual:env"',
        ]);
    });
});

describe('overload signatures', () => {
    it('does not mark a lone declaration-file signature as an overload', async () => {
        const analysis = await analyzeSource(
            analyzer,
            'types/api.d.ts',
            [
                'export function single(): void;',
                'export function pair(a: string): void;',
                'export function pair(a: number): void;',
                'export class Client {',
                '    send(): void;',
                '    on(event: "a"): void;',
                '    on(event: "b"): void;',
                '}',
                '',
            ].join('\n')
        );

        expect(
            analysis.symbols.map((symbol) => [symbol.qualifiedName, symbol.modifiers])
        ).toEqual([
            ['single', []],
            ['pair', ['overload']],
            ['pair', ['overload']],
            ['Client', []],
            ['Client.send', []],
            ['Client.on', ['overload']],
            ['Client.on', ['overload']],
        ]);
    });

    it('marks signatures but not the implementation inside namespaces', async () => {
        const analysis = await analyzeTs(
            'namespace N {\n    export function f(a: string): void;\n    export function f(a: any) {}\n}\n'
        );

        expect(
            analysis.symbols.map((symbol) => [symbol.qualifiedName, symbol.modifiers])
        ).toEqual([
            ['N', []],
            ['N.f', ['overload']],
            ['N.f', []],
        ]);
    });
});

describe('TypeScript type-only module references', () => {
    it('extracts type-only imports and exports', async () => {
        const analysis = await analyzeTs(
            [
                'import type * as T from "./t";',
                'import { type A, B } from "./ab";',
                'export { type C, D } from "./cd";',
                'export type { E } from "./e";',
                '',
            ].join('\n')
        );

        expect(
            analysis.moduleReferences.map((reference) => ({
                kind: reference.kind,
                isTypeOnly: reference.isTypeOnly,
                bindings: reference.bindings.map(
                    ({ name, alias, isTypeOnly }) => `${name}→${alias}${isTypeOnly ? ':type' : ''}`
                ),
            }))
        ).toEqual([
            { kind: 'import', isTypeOnly: true, bindings: ['*→T:type'] },
            { kind: 'import', isTypeOnly: false, bindings: ['A→A:type', 'B→B'] },
            { kind: 'reexport', isTypeOnly: false, bindings: ['C→C:type', 'D→D'] },
            { kind: 'reexport', isTypeOnly: true, bindings: ['E→E:type'] },
        ]);
    });

    it('keeps the type-only flag on `export type *`, which the grammar parses with an error', async () => {
        const analysis = await analyzeTs(
            'export type * from "./types";\nexport type * as ns from "./ns";\n'
        );

        expect(analysis.diagnostics.hasSyntaxErrors).toBe(true);
        expect(
            analysis.moduleReferences.map((reference) => [
                reference.kind,
                reference.specifier,
                reference.isTypeOnly,
            ])
        ).toEqual([
            ['export_all', './types', true],
            ['reexport', './ns', true],
        ]);
    });

    it('marks import() in type positions as type-only', async () => {
        const analysis = await analyzeTs(
            [
                'type T = typeof import("./a");',
                'let x: import("./b").Thing;',
                'function f(): Map<string, typeof import("./c")> { return new Map(); }',
                'const v = import("./d");',
                'const w = (p = import("./e")) => p;',
                '',
            ].join('\n')
        );

        expect(
            analysis.moduleReferences.map((reference) => [
                reference.kind,
                reference.specifier,
                reference.isTypeOnly,
            ])
        ).toEqual([
            ['dynamic_import', './a', true],
            ['dynamic_import', './b', true],
            ['dynamic_import', './c', true],
            ['dynamic_import', './d', false],
            ['dynamic_import', './e', false],
        ]);
    });

    it('re-exports default under its own name', async () => {
        const analysis = await analyzeTs(
            'export { default } from "./a";\nexport { default as B } from "./b";\n'
        );

        expect(analysis.moduleReferences.map((reference) => reference.bindings)).toEqual([
            [{ name: 'default', alias: 'default', isTypeOnly: false }],
            [{ name: 'default', alias: 'B', isTypeOnly: false }],
        ]);
    });
});

describe('declaration coverage', () => {
    it('extracts static function-valued class fields and skips accessor and declared fields', async () => {
        const analysis = await analyzeTs(
            'class F {\n    static handler = () => {};\n    accessor v = 1;\n    declare w: string;\n}\n'
        );

        expect(
            analysis.symbols.map((symbol) => [symbol.qualifiedName, symbol.kind, symbol.modifiers])
        ).toEqual([
            ['F', 'class', []],
            ['F.handler', 'method', ['static', 'field']],
        ]);
    });

    it('extracts destructuring defaults and nested patterns', async () => {
        const analysis = await analyzeJs(
            'const { a = 1, b: c = 2, d: { e }, ...f } = obj;\nconst [g, , h = 3] = arr;\n'
        );

        expect(analysis.symbols.map((symbol) => symbol.qualifiedName)).toEqual([
            'a',
            'c',
            'e',
            'f',
            'g',
            'h',
        ]);
    });

    it('recovers declarations after an error inside a namespace body', async () => {
        const analysis = await analyzeTs(
            'namespace N {\n    export const = ;\n    export function ok() {}\n}\n'
        );

        expect(analysis.diagnostics.hasSyntaxErrors).toBe(true);
        expect(analysis.symbols.map((symbol) => symbol.qualifiedName)).toContain('N.ok');
    });
});

/**
 * Pins behaviour documented as a limitation in docs/ANALYSIS.md, so the
 * documentation cannot drift from what the extractor actually does.
 */
describe('documented limitations', () => {
    it('reports require() syntactically, even when `require` is shadowed', async () => {
        const analysis = await analyzeJs('function load(require) {\n    return require("not-a-module");\n}\n');

        expect(analysis.moduleReferences.map((reference) => reference.specifier)).toEqual([
            'not-a-module',
        ]);
    });

    it('does not extract `export import` aliases', async () => {
        const analysis = await analyzeTs('export import Alias = N.Inner;\n');

        expect(analysis.symbols).toEqual([]);
        expect(analysis.moduleReferences).toEqual([]);
    });

    it('cannot parse `export default abstract class` with the pinned grammar', async () => {
        const analysis = await analyzeTs('export default abstract class {}\n');

        expect(analysis.diagnostics.hasSyntaxErrors).toBe(true);
        expect(analysis.symbols).toEqual([]);
    });

    it('keeps identifier escapes in their source spelling', async () => {
        const analysis = await analyzeJs('exports.\\u0061b = 1;\nfunction \\u0063d() {}\n');

        expect(analysis.symbols.map((symbol) => symbol.name)).toEqual(['\\u0061b', '\\u0063d']);
    });
});
