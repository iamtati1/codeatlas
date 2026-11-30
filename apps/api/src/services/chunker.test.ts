
import { describe, expect, it } from 'vitest';
import { createCodeChunks } from './chunker.js';

describe('createCodeChunks', () => {
    it('creates a chunk from file content', () => {
        const chunks = createCodeChunks('line 1\nline 2\nline 3');

        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toMatchObject({
            chunkIndex: 0,
            startLine: 1,
            endLine: 3,
            content: 'line 1\nline 2\nline 3',
        });
        expect(chunks[0].contentSha256).toMatch(/^[a-f0-9]{64}$/);
    });

    it('splits content into chunks of at most 100 lines', () => {
        const content = Array.from(
            { length: 250 },
            (_, index) => `line ${index + 1}`
        ).join('\n');

        const chunks = createCodeChunks(content);

        expect(chunks).toHaveLength(3);

        expect(chunks[0].startLine).toBe(1);
        expect(chunks[0].endLine).toBe(100);

        expect(chunks[1].startLine).toBe(101);
        expect(chunks[1].endLine).toBe(200);

        expect(chunks[2].startLine).toBe(201);
        expect(chunks[2].endLine).toBe(250);
    });

    it('returns an empty array for empty content', () => {
        expect(createCodeChunks('')).toEqual([]);
    });
});
