
import type { Node } from 'web-tree-sitter';
import type { SourceRange } from './types.js';

export const MAX_SIGNATURE_LENGTH = 512;

const SIGNATURE_SKIPPED_PREFIX_TYPES = new Set(['decorator', 'comment']);

/**
 * Converts a node's position to a SourceRange.
 *
 * - Lines are 1-based; `endLine` is the last line holding a character of the node.
 * - Columns are 0-based UTF-16 offsets; `endColumn` is exclusive on `endLine`.
 * - A trailing line break (`\n` or `\r\n`) is not part of the range, so a
 *   node ending at column 0 of the next row ends on the previous line instead.
 */
export function toSourceRange(node: Node): SourceRange {
    const start = node.startPosition;
    const end = node.endPosition;

    if (end.column === 0 && end.row > start.row) {
        const trimmed = trailingLineEnd(node, start.column);

        if (trimmed) {
            return {
                startLine: start.row + 1,
                endLine: end.row,
                startColumn: start.column,
                endColumn: trimmed.endColumn,
            };
        }
    }

    return {
        startLine: start.row + 1,
        endLine: end.row + 1,
        startColumn: start.column,
        endColumn: end.column,
    };
}

/** End column on the previous row when the node's text ends with a line break. */
function trailingLineEnd(node: Node, startColumn: number): { endColumn: number } | null {
    const text = node.text;

    if (!text.endsWith('\n')) {
        return null;
    }

    const contentEnd = text.endsWith('\r\n') ? text.length - 2 : text.length - 1;
    const lineStart = text.lastIndexOf('\n', contentEnd - 1) + 1;

    return {
        endColumn: lineStart === 0 ? startColumn + contentEnd : contentEnd - lineStart,
    };
}

/**
 * Builds a concise declaration header: the text from the node's first
 * non-decorator child up to (not including) `endBefore`, with whitespace
 * collapsed and the result capped at MAX_SIGNATURE_LENGTH characters.
 */
export function buildSignature(
    source: string,
    node: Node,
    endBefore: Node | null = null
): string | null {
    const endIndex = endBefore ? endBefore.startIndex : node.endIndex;

    return normalizeSignature(source.slice(signatureStartIndex(node), endIndex));
}

/** Start of a node's text after any leading decorators or comments. */
export function signatureStartIndex(node: Node): number {
    let startIndex = node.startIndex;

    for (const child of node.children) {
        if (!child || !SIGNATURE_SKIPPED_PREFIX_TYPES.has(child.type)) {
            break;
        }

        startIndex = child.endIndex;
    }

    return startIndex;
}

export function normalizeSignature(text: string): string | null {
    let signature = text
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\s*[;,=]$/, '')
        .trim();

    if (signature.length === 0) {
        return null;
    }

    if (signature.length > MAX_SIGNATURE_LENGTH) {
        let cut = MAX_SIGNATURE_LENGTH - 1;
        const lastCode = signature.charCodeAt(cut - 1);

        // Do not split a UTF-16 surrogate pair.
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
            cut--;
        }

        signature = `${signature.slice(0, cut)}…`;
    }

    return signature;
}
