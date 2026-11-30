
import { afterAll, describe, expect, it } from 'vitest';
import { createSourceAnalyzer } from '../../analyze-file.js';
import { analyzeSource, findSymbol, symbolTable } from '../../test-support/analyze.js';
import type { FileAnalysis } from '../../types.js';

const analyzer = createSourceAnalyzer();

afterAll(() => {
    analyzer.dispose();
});

function analyzeCjs(content: string) {
    return analyzeSource(analyzer, 'lib/module.cjs', content);
}

function exportBindings(analysis: FileAnalysis) {
    return analysis.moduleReferences
        .filter((reference) => reference.kind === 'export')
        .map((reference) => ({
            specifier: reference.specifier,
            bindings: reference.bindings.map(({ name, alias }) => `${name}→${alias}`),
            line: reference.range.startLine,
        }));
}

describe('CommonJS exports', () => {
    it('exports.foo = function () {}', async () => {
        const analysis = await analyzeCjs('exports.foo = function () {};\n');

        expect(symbolTable(analysis)).toEqual([['foo', 'function', 1, 1, 'named']]);
        expect(findSymbol(analysis, 'foo')).toMatchObject({
            signature: 'exports.foo = function ()',
            modifiers: ['commonjs'],
            range: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 29 },
        });
        expect(analysis.moduleReferences).toEqual([]);
    });

    it('module.exports.foo = () => {}', async () => {
        const analysis = await analyzeCjs('module.exports.foo = async () => {};\n');

        expect(symbolTable(analysis)).toEqual([['foo', 'function', 1, 1, 'named']]);
        expect(findSymbol(analysis, 'foo')).toMatchObject({
            signature: 'module.exports.foo = async () =>',
            modifiers: ['commonjs', 'async'],
        });
    });

    it('exports["foo"] = function () {} uses the unquoted property name', async () => {
        const analysis = await analyzeCjs(
            [
                'exports["foo"] = function () {};',
                "exports['bar-baz'] = 1;",
                'exports[`tpl`] = class {};',
                'exports["a\\u0062"] = 2;',
                '',
            ].join('\n')
        );

        expect(symbolTable(analysis)).toEqual([
            ['foo', 'function', 1, 1, 'named'],
            ['bar-baz', 'variable', 2, 2, 'named'],
            ['tpl', 'class', 3, 3, 'named'],
            ['ab', 'variable', 4, 4, 'named'],
        ]);
        expect(findSymbol(analysis, 'foo').signature).toBe('exports["foo"] = function ()');
    });

    it('ignores computed exports whose key is not a literal', async () => {
        const analysis = await analyzeCjs(
            'exports[key] = 1;\nexports[`${prefix}x`] = 2;\nexports[0] = 3;\n'
        );

        expect(analysis.symbols).toEqual([]);
        expect(analysis.moduleReferences).toEqual([]);
    });

    it('module.exports = class {} is the default export', async () => {
        const analysis = await analyzeCjs('module.exports = class {\n    run() {}\n};\n');

        expect(symbolTable(analysis)).toEqual([
            ['default', 'class', 1, 3, 'default'],
            ['default.run', 'method', 2, 2, 'none'],
        ]);
        expect(findSymbol(analysis, 'default')).toMatchObject({
            signature: 'class',
            modifiers: ['commonjs'],
        });
    });

    it('module.exports = function named() {} is the default export', async () => {
        const analysis = await analyzeCjs('module.exports = function build() {};\n');

        expect(symbolTable(analysis)).toEqual([['default', 'function', 1, 1, 'default']]);
        expect(findSymbol(analysis, 'default').signature).toBe('function build()');
    });

    it('module.exports = { foo } records bindings, not new symbols', async () => {
        const analysis = await analyzeCjs(
            [
                'function foo() {}',
                'module.exports = {',
                '    foo,',
                '    renamed: other,',
                '    run() {},',
                '    make: () => 1,',
                '    ...spread,',
                '};',
                '',
            ].join('\n')
        );

        expect(symbolTable(analysis)).toEqual([
            ['foo', 'function', 1, 1, 'none'],
            ['run', 'function', 5, 5, 'named'],
            ['make', 'function', 6, 6, 'named'],
        ]);
        expect(exportBindings(analysis)).toEqual([
            { specifier: null, bindings: ['foo→foo', 'other→renamed'], line: 2 },
        ]);
    });

    it('module.exports = { key: <expression> } exports a variable, not a binding to a nonexistent name', async () => {
        const analysis = await analyzeCjs(
            [
                'module.exports = {',
                '    count: 42,',
                '    result: createResult(),',
                '    config: { enabled: true },',
                "    'quoted-key': `text`,",
                '};',
                '',
            ].join('\n')
        );

        expect(symbolTable(analysis)).toEqual([
            ['count', 'variable', 2, 2, 'named'],
            ['result', 'variable', 3, 3, 'named'],
            ['config', 'variable', 4, 4, 'named'],
            ['quoted-key', 'variable', 5, 5, 'named'],
        ]);
        expect(findSymbol(analysis, 'count')).toMatchObject({
            signature: 'count',
            modifiers: ['commonjs'],
            range: { startLine: 2, startColumn: 4, endLine: 2, endColumn: 13 },
        });
        expect(analysis.moduleReferences).toEqual([]);
    });

    it('keeps identifier and member-expression values as bindings alongside other members', async () => {
        const analysis = await analyzeCjs(
            [
                'module.exports = {',
                '    helper,',
                '    alias: helper,',
                '    nested: lib.value,',
                '    count: 1,',
                '    run() {},',
                '    make: () => 2,',
                '    Model: class {},',
                '};',
                '',
            ].join('\n')
        );

        expect(symbolTable(analysis)).toEqual([
            ['count', 'variable', 5, 5, 'named'],
            ['run', 'function', 6, 6, 'named'],
            ['make', 'function', 7, 7, 'named'],
            ['Model', 'class', 8, 8, 'named'],
        ]);
        expect(exportBindings(analysis)).toEqual([
            {
                specifier: null,
                bindings: ['helper→helper', 'helper→alias', 'lib.value→nested'],
                line: 1,
            },
        ]);
    });

    it('ignores object members whose computed key is not a literal', async () => {
        const analysis = await analyzeCjs(
            'module.exports = { [key]: 1, [other]() {}, [name]: value, ["literal"]: 2 };\n'
        );

        expect(symbolTable(analysis)).toEqual([['literal', 'variable', 1, 1, 'named']]);
        expect(analysis.moduleReferences).toEqual([]);
    });

    it('module.exports = identifier is an export= binding', async () => {
        const analysis = await analyzeCjs('module.exports = router;\n');

        expect(analysis.symbols).toEqual([]);
        expect(exportBindings(analysis)).toEqual([
            { specifier: null, bindings: ['router→export='], line: 1 },
        ]);
    });

    it('re-exporting an existing binding does not create a duplicate symbol', async () => {
        const analysis = await analyzeCjs(
            [
                'function helper() {}',
                'module.exports.helper = helper;',
                'exports.alias = helper;',
                'exports.nested = lib.value;',
                '',
            ].join('\n')
        );

        expect(symbolTable(analysis)).toEqual([['helper', 'function', 1, 1, 'none']]);
        expect(exportBindings(analysis)).toEqual([
            { specifier: null, bindings: ['helper→helper'], line: 2 },
            { specifier: null, bindings: ['helper→alias'], line: 3 },
            { specifier: null, bindings: ['lib.value→nested'], line: 4 },
        ]);
    });

    it('supports module["exports"] in place of module.exports', async () => {
        const analysis = await analyzeCjs(
            [
                'module["exports"].a = function () {};',
                "module['exports']['b'] = 1;",
                'module[`exports`] = { c };',
                'module[name].d = 1;',
                '',
            ].join('\n')
        );

        expect(symbolTable(analysis)).toEqual([
            ['a', 'function', 1, 1, 'named'],
            ['b', 'variable', 2, 2, 'named'],
        ]);
        expect(exportBindings(analysis)).toEqual([
            { specifier: null, bindings: ['c→c'], line: 3 },
        ]);
    });

    it('follows chained assignments to the final value', async () => {
        const analysis = await analyzeCjs(
            [
                'exports = module.exports = createApplication;',
                'exports.a = exports.b = function () {};',
                '',
            ].join('\n')
        );

        expect(symbolTable(analysis)).toEqual([
            ['a', 'function', 2, 2, 'named'],
            ['b', 'function', 2, 2, 'named'],
        ]);
        expect(exportBindings(analysis)).toEqual([
            { specifier: null, bindings: ['createApplication→export='], line: 1 },
        ]);
    });

    it('only recognises assignments at program scope', async () => {
        const analysis = await analyzeCjs(
            'function setup() {\n    exports.inner = 1;\n}\nif (cond) {\n    exports.conditional = 2;\n}\n'
        );

        expect(analysis.symbols.map((symbol) => symbol.qualifiedName)).toEqual(['setup']);
        expect(analysis.moduleReferences).toEqual([]);
    });
});
