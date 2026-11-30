
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';

export interface ProcessedFileContent {
    content: string | null;
    contentSha256: string;
    sizeBytes: number;
    isBinary: boolean;
    isEmpty: boolean;
}

export const MAX_FILE_SIZE_BYTES = 1_000_000;

export function processFileContent(
    buffer: Buffer
): ProcessedFileContent {
    const sizeBytes = buffer.length;

    if (sizeBytes > MAX_FILE_SIZE_BYTES) {
        throw new Error(
            `File exceeds the maximum allowed size of ${MAX_FILE_SIZE_BYTES} bytes.`
        );
    }

    const contentSha256 = createHash('sha256')
        .update(buffer)
        .digest('hex');

    const isEmpty = sizeBytes === 0;

    const containsNullByte = buffer.includes(0);

    const hasValidUtf8 = isUtf8(buffer);

    const isBinary = containsNullByte || !hasValidUtf8;

    if (isBinary || isEmpty) {
        return {
            content: null,
            contentSha256,
            sizeBytes,
            isBinary,
            isEmpty,
        };
    }

    return {
        content: buffer.toString('utf8'),
        contentSha256,
        sizeBytes,
        isBinary: false,
        isEmpty: false,
    };
}
