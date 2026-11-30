
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createCodeChunks } from './chunker.js';
import { reconstructSource } from './source-content.js';

const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');

/** Chunks and file hash exactly as ingestion stores them. */
function stored(content: string) {
    const bytes = Buffer.from(content, 'utf8');
    return {
        chunks: createCodeChunks(content).map((chunk) => ({ chunkIndex: chunk.chunkIndex, content: chunk.content })),
        expected: { sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length },
    };
}

describe('reconstructSource', () => {
    it.each([
        ['one line without a newline', 'abc'],
        ['a trailing newline', 'abc\n'],
        ['only a newline', '\n'],
        ['CRLF line endings', 'a\r\nb\r\n'],
        ['blank lines', 'a\n\n\nb\n\n'],
        ['exactly 100 lines', lines(100)],
        ['100 lines and a trailing newline (empty second chunk)', `${lines(100)}\n`],
        ['many chunks', `${lines(1_234)}\n`],
        ['Unicode and a BOM', '﻿const é = "😀";\n'],
    ])('rebuilds %s exactly from the chunks ingestion writes', (_label, content) => {
        const { chunks, expected } = stored(content);

        expect(reconstructSource(chunks, expected)).toEqual({
            ok: true,
            content,
            lineCount: content.split('\n').length,
        });
    });

    it('orders chunks by index regardless of input order', () => {
        const { chunks, expected } = stored(lines(350));

        expect(reconstructSource([...chunks].reverse(), expected)).toMatchObject({ ok: true });
    });

    it('rejects missing, duplicated, or altered chunks instead of returning partial content', () => {
        const { chunks, expected } = stored(lines(350));
        const altered = (change: (content: string) => string) =>
            chunks.map((chunk, index) => (index === 1 ? { ...chunk, content: change(chunk.content) } : chunk));

        expect(reconstructSource([], expected)).toEqual({ ok: false, problem: 'no stored chunks' });
        expect(reconstructSource(chunks.slice(1), expected)).toMatchObject({
            ok: false,
            problem: expect.stringContaining('missing'),
        });
        expect(reconstructSource([...chunks, chunks[0]!], expected)).toMatchObject({ ok: false });
        expect(reconstructSource(altered((content) => `${content} `), expected)).toMatchObject({
            ok: false,
            problem: expect.stringContaining('size mismatch'),
        });
        expect(reconstructSource(altered((content) => content.replace('l', 'L')), expected)).toEqual({
            ok: false,
            problem: 'SHA-256 mismatch',
        });
    });
});
