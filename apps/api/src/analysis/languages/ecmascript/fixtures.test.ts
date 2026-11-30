
import { afterAll, describe, expect, it } from 'vitest';
import { createSourceAnalyzer } from '../../analyze-file.js';
import {
    analyzeSource,
    findSymbol,
    readFixture,
    symbolTable,
} from '../../test-support/analyze.js';

const analyzer = createSourceAnalyzer();

afterAll(() => {
    analyzer.dispose();
});

async function analyzeFixture(name: string) {
    return analyzeSource(
        analyzer,
        `src/${name}`,
        await readFixture(`ecmascript/${name}`)
    );
}

describe('ECMAScript fixtures', () => {
    it('extracts TypeScript declarations with names, kinds, and lines', async () => {
        const analysis = await analyzeFixture('services.ts');

        expect(symbolTable(analysis)).toEqual([
            ['User', 'interface', 4, 7, 'named'],
            ['UserId', 'type', 9, 9, 'named'],
            ['Role', 'enum', 11, 14, 'named'],
            ['Repository', 'class', 16, 20, 'named'],
            ['Repository.find', 'method', 19, 19, 'none'],
            ['UserService', 'class', 22, 45, 'named'],
            ['UserService.constructor', 'method', 26, 28, 'none'],
            ['UserService.find', 'method', 30, 33, 'none'],
            ['UserService.count', 'method', 35, 37, 'none'],
            ['UserService.handle', 'method', 39, 42, 'none'],
            ['UserService.[Symbol.dispose]', 'method', 44, 44, 'none'],
            ['parse', 'function', 47, 47, 'named'],
            ['parse', 'function', 48, 48, 'named'],
            ['parse', 'function', 49, 51, 'named'],
            ['loadConfig', 'function', 53, 54, 'named'],
            ['Validation', 'module', 56, 60, 'named'],
            ['Validation.isEmail', 'function', 57, 59, 'named'],
            ['AppServer', 'class', 62, 62, 'default'],
        ]);

        expect(analysis.diagnostics).toMatchObject({
            hasSyntaxErrors: false,
            limitHit: null,
            skippedLocalDeclarations: 1,
        });
    });

    it('records TypeScript signatures and modifiers', async () => {
        const analysis = await analyzeFixture('services.ts');

        expect(findSymbol(analysis, 'UserService')).toMatchObject({
            signature:
                'class UserService extends Repository<User> implements Disposable',
            range: { startLine: 22, startColumn: 7, endLine: 45, endColumn: 1 },
        });
        expect(findSymbol(analysis, 'UserService.find')).toMatchObject({
            signature: 'async find(id: string): Promise<User | null>',
            modifiers: ['async'],
        });
        expect(findSymbol(analysis, 'UserService.count').modifiers).toEqual(['get']);
        expect(findSymbol(analysis, 'UserService.handle')).toMatchObject({
            signature:
                'private handle = async (event: string): Promise<void> =>',
            modifiers: ['private', 'field', 'async'],
        });
        expect(findSymbol(analysis, 'Repository')).toMatchObject({
            modifiers: ['abstract'],
            signature: 'abstract class Repository<T>',
        });
        expect(findSymbol(analysis, 'Repository.find').modifiers).toEqual(['abstract']);
        expect(findSymbol(analysis, 'loadConfig')).toMatchObject({
            signature: 'const loadConfig = async (path: string): Promise<string> =>',
            modifiers: ['const', 'async'],
        });

        const overloads = analysis.symbols.filter(
            (symbol) => symbol.qualifiedName === 'parse'
        );

        expect(overloads.map((symbol) => symbol.modifiers)).toEqual([
            ['overload'],
            ['overload'],
            [],
        ]);
    });

    it('extracts CommonJS modules, requires, and object-literal methods', async () => {
        const analysis = await analyzeFixture('legacy.js');

        expect(symbolTable(analysis)).toEqual([
            ['path', 'variable', 3, 3, 'none'],
            ['promisify', 'variable', 4, 4, 'none'],
            ['helper', 'function', 6, 8, 'none'],
            ['cache', 'variable', 10, 15, 'none'],
            ['cache.get', 'method', 11, 13, 'none'],
            ['cache.clear', 'method', 14, 14, 'none'],
            ['readConfig', 'function', 17, 19, 'named'],
            ['VERSION', 'variable', 21, 21, 'named'],
            ['load', 'function', 23, 23, 'named'],
        ]);

        expect(findSymbol(analysis, 'readConfig').modifiers).toEqual([
            'commonjs',
            'async',
        ]);

        expect(analysis.moduleReferences).toEqual([
            expect.objectContaining({
                kind: 'require',
                specifier: 'path',
                bindings: [{ name: '*', alias: 'path', isTypeOnly: false }],
            }),
            expect.objectContaining({
                kind: 'require',
                specifier: 'util',
                bindings: [{ name: 'promisify', alias: 'promisify', isTypeOnly: false }],
            }),
            expect.objectContaining({
                kind: 'export',
                specifier: null,
                bindings: [
                    { name: 'helper', alias: 'helper', isTypeOnly: false },
                    { name: 'cache', alias: 'cache', isTypeOnly: false },
                ],
            }),
        ]);
    });

    it('parses JSX components', async () => {
        const analysis = await analyzeFixture('Counter.jsx');

        expect(analysis.language).toBe('javascript');
        expect(analysis.diagnostics.hasSyntaxErrors).toBe(false);
        expect(symbolTable(analysis)).toEqual([
            ['Counter', 'function', 3, 11, 'named'],
            ['App', 'function', 13, 15, 'default'],
        ]);
        expect(analysis.moduleReferences[0]?.bindings).toEqual([
            { name: 'default', alias: 'React', isTypeOnly: false },
            { name: 'useState', alias: 'useState', isTypeOnly: false },
        ]);
    });

    it('parses TSX components, dynamic imports, and local export lists', async () => {
        const analysis = await analyzeFixture('Profile.tsx');

        expect(analysis.language).toBe('tsx');
        expect(analysis.diagnostics.hasSyntaxErrors).toBe(false);
        expect(symbolTable(analysis)).toEqual([
            ['ProfileProps', 'interface', 3, 6, 'named'],
            ['Profile', 'function', 8, 13, 'named'],
            ['useGreeting', 'function', 15, 17, 'named'],
            ['Lazy', 'function', 19, 19, 'none'],
        ]);
        expect(
            analysis.moduleReferences.map((reference) => [
                reference.kind,
                reference.specifier,
                reference.isTypeOnly,
                reference.range.startLine,
            ])
        ).toEqual([
            ['import', 'react', true, 1],
            ['dynamic_import', './Settings', false, 19],
            ['export', null, false, 21],
        ]);
    });

    it('extracts ambient declarations from .d.ts files', async () => {
        const analysis = await analyzeFixture('globals.d.ts');

        expect(analysis.language).toBe('typescript');
        expect(symbolTable(analysis)).toEqual([
            ['"virtual:config"', 'module', 1, 4, 'none'],
            ['"virtual:config".apiUrl', 'variable', 2, 2, 'named'],
            ['"virtual:config".reload', 'function', 3, 3, 'named'],
            ['global', 'module', 6, 10, 'none'],
            ['global.Window', 'interface', 7, 9, 'none'],
            ['track', 'function', 12, 12, 'none'],
            ['Telemetry', 'class', 14, 16, 'named'],
            ['Telemetry.send', 'method', 15, 15, 'none'],
        ]);

        // Ambient function and method signatures are declarations, not overloads.
        expect(findSymbol(analysis, 'track').modifiers).toEqual(['declare']);
        expect(findSymbol(analysis, 'Telemetry.send').modifiers).toEqual([]);
    });

    it('returns diagnostics and recovers declarations around syntax errors', async () => {
        const analysis = await analyzeFixture('broken.ts');

        expect(analysis.diagnostics.hasSyntaxErrors).toBe(true);
        expect(analysis.diagnostics.errorNodeCount).toBeGreaterThan(0);
        expect(symbolTable(analysis)).toEqual([
            ['first', 'function', 1, 3, 'named'],
            ['recovered', 'function', 9, 9, 'none'],
        ]);
    });
});
