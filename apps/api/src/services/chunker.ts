
import { createHash } from 'node:crypto';

export interface CodeChunk {
    chunkIndex: number;
    startLine: number;
    endLine: number;
    content: string;
    contentSha256: string;
}

const MAX_LINES_PER_CHUNK = 100;

export function createCodeChunks(
    content: string
): CodeChunk[] {
    if (!content) {
        return [];
    }

    const lines = content.split('\n');
    const chunks: CodeChunk[] = [];

    for (
        let start = 0;
        start < lines.length;
        start += MAX_LINES_PER_CHUNK
    ) {
        const chunkLines = lines.slice(
            start,
            start + MAX_LINES_PER_CHUNK
        );

        const chunkContent = chunkLines.join('\n');

        const contentSha256 = createHash('sha256')
            .update(chunkContent)
            .digest('hex');

        chunks.push({
            chunkIndex: chunks.length,
            startLine: start + 1,
            endLine: start + chunkLines.length,
            content: chunkContent,
            contentSha256,
        });
    }

    return chunks;
}
