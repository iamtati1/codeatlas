
import { afterAll, describe, expect, it } from 'vitest';
import { ParserRuntime } from './parser-runtime.js';
import { toSourceRange } from './source-range.js';

const runtime = new ParserRuntime();

afterAll(() => {
    runtime.dispose();
});

async function rangeOfRoot(source: string) {
    const outcome = await runtime.withTree('typescript', source, { timeoutMs: 1_000 }, (tree) =>
        toSourceRange(tree.rootNode)
    );

    if (outcome.status !== 'parsed') {
        expect.fail('expected a parsed tree');
    }

    return outcome.value;
}

describe('toSourceRange', () => {
    it('reports 1-based lines and an exclusive 0-based end column', async () => {
        expect(await rangeOfRoot('let a = 1;')).toEqual({
            startLine: 1,
            endLine: 1,
            startColumn: 0,
            endColumn: 10,
        });
    });

    it('excludes a trailing line break from the end position', async () => {
        // Tree-sitter ends the program at column 0 of the line after the
        // newline; the range must instead end after `;` on line 1.
        expect(await rangeOfRoot('let a = 1;\n')).toEqual({
            startLine: 1,
            endLine: 1,
            startColumn: 0,
            endColumn: 10,
        });
        expect(await rangeOfRoot('let a = 1;\nlet bb = 22;\n')).toEqual({
            startLine: 1,
            endLine: 2,
            startColumn: 0,
            endColumn: 12,
        });
    });

    it('excludes CRLF line breaks from the end column', async () => {
        expect(await rangeOfRoot('let a = 1;\r\nlet bb = 22;\r\n')).toEqual({
            startLine: 1,
            endLine: 2,
            startColumn: 0,
            endColumn: 12,
        });
    });
});
