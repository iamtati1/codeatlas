import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { processFileContent } from './content-processor.js';

describe('processFileContent', () => {
    it('processes a text file and calculates its SHA-256 hash', () => {
        const buffer = Buffer.from('Hello World!', 'utf8');

        const result = processFileContent(buffer);

        const expectedHash = createHash('sha256')
            .update(buffer)
            .digest('hex');

        expect(result).toEqual({
            content: 'Hello World!',
            contentSha256: expectedHash,
            sizeBytes: 12,
            isBinary: false,
            isEmpty: false,
        });
    });

    it('identifies binary files', () => {
        const buffer = Buffer.from([0x48, 0x00, 0x49]);

        const result = processFileContent(buffer);

        expect(result.content).toBeNull();
        expect(result.isBinary).toBe(true);
        expect(result.sizeBytes).toBe(3);
    });

    it('identifies empty files', () => {
        const buffer = Buffer.alloc(0);

        const result = processFileContent(buffer);

        expect(result.content).toBeNull();
        expect(result.isEmpty).toBe(true);
        expect(result.isBinary).toBe(false);
        expect(result.sizeBytes).toBe(0);
    });

    it('rejects files larger than 1 MB', () => {
        const buffer = Buffer.alloc(1_000_001);

        expect(() => processFileContent(buffer)).toThrow(
            'File exceeds the maximum allowed size'
        );
    });

    it('identifies files containing invalid UTF-8', () => {
        const buffer = Buffer.from([0xc3, 0x28]);

        const result = processFileContent(buffer);

        expect(result.content).toBeNull();
        expect(result.isBinary).toBe(true);
        expect(result.isEmpty).toBe(false);
    });
});