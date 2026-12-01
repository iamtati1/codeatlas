import { randomBytes } from 'node:crypto';
import type { Evidence } from '../retrieval/retrieve.js';
import { sha256 } from '../retrieval/spans.js';

/**
 * Citation markers and their server-side validation.
 *
 * Each request gives every evidence item a fresh random id. The provider may
 * only cite by writing `[E:<id>]`. The server:
 *
 * 1. converts markers for ids it sent into `[[cite:n]]` (n = order of first
 *    use) while streaming, and silently drops any other marker, so ids from
 *    another request, invented ids, and typos never become citations;
 * 2. neutralizes `[[cite:…]]` text the provider writes itself, so it cannot
 *    spoof a citation;
 * 3. after the answer, validates every cited evidence item against the
 *    pinned run (run id, line range, text hash) before persisting it.
 *
 * Citation metadata (path, lines, text) always comes from the server's own
 * evidence, never from model output.
 */

export const MARKER_PATTERN = /\[E:([a-z0-9]{6})\]/g;
/** Longest prefix worth holding: a placeholder like `[[cite:9999]]` minus its last ']'. */
const MAX_HELD_LENGTH = '[[cite:9999]'.length;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function randomMarkerId(): string {
    const bytes = randomBytes(6);
    return [...bytes].map((byte) => ALPHABET[byte % ALPHABET.length]).join('');
}

export interface IdentifiedEvidence extends Evidence {
    markerId: string;
}

export function assignMarkerIds(evidence: readonly Evidence[], nextId: () => string = randomMarkerId): IdentifiedEvidence[] {
    const used = new Set<string>();
    return evidence.map((item) => {
        let id = nextId();
        while (used.has(id)) id = nextId();
        used.add(id);
        return { ...item, markerId: id };
    });
}

/** Removes citation placeholders, e.g. from history sent back to a provider. */
export function stripCitations(text: string): string {
    return text.replace(/\[\[cite:\d+\]\]/g, '').replace(MARKER_PATTERN, '');
}

/**
 * Streaming marker conversion. `push` returns text that is safe to show:
 * complete markers are converted or dropped, and a trailing partial marker
 * is held back until the next chunk (or `flush`).
 */
export function createCitationStream(validIds: ReadonlySet<string>) {
    let pending = '';
    const order: string[] = [];

    const convert = (text: string) =>
        text
            // A provider cannot write its own citation placeholders.
            .replace(/\[\[cite:/g, '[ [cite:')
            .replace(MARKER_PATTERN, (_match, id: string) => {
                if (!validIds.has(id)) return '';
                if (!order.includes(id)) order.push(id);
                return `[[cite:${order.indexOf(id) + 1}]]`;
            });

    return {
        push(chunk: string): string {
            pending += chunk;
            // Hold back a possible partial marker or placeholder ("[E:ab", "[[cit"):
            // from the earliest '[' in the tail that has no closing ']' yet.
            let hold = '';
            const tailStart = Math.max(0, pending.length - MAX_HELD_LENGTH);
            for (let index = tailStart; index < pending.length; index++) {
                if (pending[index] === '[' && !pending.slice(index).includes(']')) {
                    hold = pending.slice(index);
                    pending = pending.slice(0, index);
                    break;
                }
            }
            const out = convert(pending);
            pending = hold;
            return out;
        },
        flush(): string {
            const out = convert(pending);
            pending = '';
            return out;
        },
        /** Evidence ids in the order they were first cited. */
        get order(): readonly string[] {
            return order;
        },
    };
}

export interface CitationRecord {
    ordinal: number;
    repositoryId: string;
    analysisRunId: string;
    repositoryFileId: string;
    path: string;
    kind: 'code' | 'docs';
    startLine: number;
    endLine: number;
    citedText: string;
    citedTextSha256: string;
    fileSha256: string;
}

export interface CitationValidation {
    records: CitationRecord[];
    rejected: { markerId: string; reason: string }[];
}

/**
 * Validates cited evidence ids against the evidence sent for this request.
 * Ordinals stay as shown in the streamed text; a rejected id leaves a gap
 * rather than renumbering text that was already displayed.
 */
export function validateCitations(
    order: readonly string[],
    evidence: readonly IdentifiedEvidence[],
    pinned: { repositoryId: string; analysisRunId: string }
): CitationValidation {
    const byId = new Map(evidence.map((item) => [item.markerId, item]));
    const records: CitationRecord[] = [];
    const rejected: CitationValidation['rejected'] = [];

    order.forEach((markerId, index) => {
        const item = byId.get(markerId);
        const lineCount = item ? item.text.split('\n').length : 0;
        const reason = !item
            ? 'unknown citation id'
            : item.endLine < item.startLine || item.startLine < 1 || item.endLine - item.startLine + 1 !== lineCount
              ? 'invalid line range'
              : sha256(item.text) !== item.textSha256
                ? 'cited text does not match its hash'
                : null;
        if (reason || !item) {
            rejected.push({ markerId, reason: reason ?? 'unknown citation id' });
            return;
        }
        records.push({
            ordinal: index + 1,
            repositoryId: pinned.repositoryId,
            analysisRunId: pinned.analysisRunId,
            repositoryFileId: item.fileId,
            path: item.path,
            kind: item.kind,
            startLine: item.startLine,
            endLine: item.endLine,
            citedText: item.text,
            citedTextSha256: item.textSha256,
            fileSha256: item.fileSha256,
        });
    });

    return { records, rejected };
}

/** Removes `[[cite:n]]` placeholders whose citation was rejected. */
export function removeRejectedPlaceholders(text: string, kept: ReadonlySet<number>): string {
    return text.replace(/\[\[cite:(\d+)\]\]/g, (match, ordinal: string) => (kept.has(Number(ordinal)) ? match : ''));
}
