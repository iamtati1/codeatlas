
import { createHash } from 'node:crypto';

export interface StoredChunk {
    chunkIndex: number;
    content: string;
}

export type ReconstructedSource =
    | { ok: true; content: string; lineCount: number }
    | { ok: false; problem: string };

/**
 * Rebuilds a file's exact source from its stored chunks.
 *
 * `createCodeChunks` splits the text on '\n', stores 100 lines per chunk,
 * and joins each chunk's lines with '\n'. Joining the chunks with '\n' in
 * `chunk_index` order is therefore the exact inverse, including CRLF line
 * endings and a trailing newline.
 *
 * The result is accepted only if the chunks are complete (indexes 0..n-1)
 * and the UTF-8 bytes match the file's recorded SHA-256 and size, so a
 * partial or mismatched file is never returned.
 */
export function reconstructSource(
    chunks: readonly StoredChunk[],
    expected: { sha256: string; sizeBytes: number }
): ReconstructedSource {
    if (chunks.length === 0) {
        return { ok: false, problem: 'no stored chunks' };
    }

    const ordered = [...chunks].sort((left, right) => left.chunkIndex - right.chunkIndex);

    if (ordered.some((chunk, index) => chunk.chunkIndex !== index)) {
        return { ok: false, problem: 'chunks are missing or duplicated' };
    }

    const content = ordered.map((chunk) => chunk.content).join('\n');
    const bytes = Buffer.from(content, 'utf8');

    if (bytes.length !== expected.sizeBytes) {
        return { ok: false, problem: `size mismatch (${bytes.length} bytes, expected ${expected.sizeBytes})` };
    }

    if (createHash('sha256').update(bytes).digest('hex') !== expected.sha256) {
        return { ok: false, problem: 'SHA-256 mismatch' };
    }

    return { ok: true, content, lineCount: content.split('\n').length };
}
