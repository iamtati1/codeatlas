import { createHash } from 'node:crypto';
import { termsForText } from './identifiers.js';

/**
 * Symbol-aware retrieval spans, derived at query time.
 *
 * Stored chunks stay fixed 100-line blocks (the exact-reconstruction
 * format). For retrieval, each matched place in a file becomes a span:
 *
 * - a matched symbol → its whole definition, or its first `maxSpanLines`
 *   lines when it is larger (marked truncated);
 * - a text match inside a chunk → the innermost symbol around the best
 *   matching line when it fits, otherwise a window around that line;
 * - a file without symbols → the matched stored chunk itself (the
 *   deterministic fallback);
 * - a path-only or dependency match → the named symbols, or the file head.
 *
 * Line numbers are 1-based and inclusive, and always refer to the verified
 * file text, so citations point at exact source lines.
 */

export interface SpanSymbol {
    qualifiedName: string;
    kind: string;
    startLine: number;
    endLine: number;
}

export type SpanAnchor =
    | { type: 'symbol'; symbol: SpanSymbol; score: number; reason: string }
    | { type: 'text'; startLine: number; endLine: number; score: number; reason: string; terms?: readonly string[] }
    | { type: 'head'; score: number; reason: string }
    | { type: 'named'; names: string[]; score: number; reason: string };

export interface Span {
    startLine: number;
    endLine: number;
    score: number;
    reasons: string[];
    /** The symbol the span covers, when it is exactly one symbol. */
    symbol: string | null;
    /** The span is a bounded excerpt of a larger symbol. */
    truncated: boolean;
}

export interface SpanOptions {
    maxSpanLines: number;
    /** Lines on each side of a best-matching line for text windows. */
    windowRadius: number;
    /** Lines shown for a file head. */
    headLines: number;
}

export const DEFAULT_SPAN_OPTIONS: SpanOptions = { maxSpanLines: 100, windowRadius: 15, headLines: 40 };

function lineCount(span: { startLine: number; endLine: number }): number {
    return span.endLine - span.startLine + 1;
}

/** The line in [start, end] matching the most distinct terms; earliest wins ties. */
export function bestMatchingLine(lines: readonly string[], startLine: number, endLine: number, terms: readonly string[]): number {
    const wanted = new Set(terms);
    let best = startLine;
    let bestScore = -1;
    for (let line = startLine; line <= endLine && line <= lines.length; line++) {
        const text = lines[line - 1] ?? '';
        const lower = text.toLowerCase();
        let score = 0;
        for (const term of termsForText(text)) if (wanted.has(term)) score += 2;
        for (const term of wanted) if (term.length >= 4 && lower.includes(term)) score += 1;
        if (score > bestScore) {
            best = line;
            bestScore = score;
        }
    }
    return best;
}

/** Smallest symbol whose range contains `line`. Ties: later start, then name. */
export function innermostSymbol(symbols: readonly SpanSymbol[], line: number): SpanSymbol | null {
    let found: SpanSymbol | null = null;
    for (const symbol of symbols) {
        if (symbol.startLine > line || symbol.endLine < line) continue;
        if (
            !found ||
            lineCount(symbol) < lineCount(found) ||
            (lineCount(symbol) === lineCount(found) && symbol.startLine > found.startLine)
        ) {
            found = symbol;
        }
    }
    return found;
}

function clamp(span: { startLine: number; endLine: number }, totalLines: number) {
    return { startLine: Math.max(1, span.startLine), endLine: Math.min(totalLines, span.endLine) };
}

function symbolSpan(symbol: SpanSymbol, options: SpanOptions, totalLines: number, score: number, reason: string): Span {
    const fits = lineCount(symbol) <= options.maxSpanLines;
    const range = clamp(
        { startLine: symbol.startLine, endLine: fits ? symbol.endLine : symbol.startLine + options.maxSpanLines - 1 },
        totalLines
    );
    return { ...range, score, reasons: [reason], symbol: symbol.qualifiedName, truncated: !fits };
}

function anchorToSpans(
    anchor: SpanAnchor,
    lines: readonly string[],
    symbols: readonly SpanSymbol[],
    terms: readonly string[],
    options: SpanOptions
): Span[] {
    const total = lines.length;

    if (anchor.type === 'symbol') {
        return [symbolSpan(anchor.symbol, options, total, anchor.score, anchor.reason)];
    }

    if (anchor.type === 'head') {
        const range = clamp({ startLine: 1, endLine: options.headLines }, total);
        return [{ ...range, score: anchor.score, reasons: [anchor.reason], symbol: null, truncated: total > options.headLines }];
    }

    if (anchor.type === 'named') {
        const wanted = new Set(anchor.names);
        const matched = symbols
            .filter((symbol) => wanted.has(symbol.qualifiedName) || wanted.has(symbol.qualifiedName.split('.').pop() ?? ''))
            .sort((left, right) => left.startLine - right.startLine)
            .slice(0, 2);
        if (matched.length === 0) return anchorToSpans({ type: 'head', score: anchor.score, reason: anchor.reason }, lines, symbols, terms, options);
        return matched.map((symbol) => symbolSpan(symbol, options, total, anchor.score, anchor.reason));
    }

    // Text match within a stored chunk's line range.
    const range = clamp(anchor, total);
    const anchorTerms = anchor.terms ?? terms;
    if (symbols.length === 0) {
        // Deterministic fallback when symbol data is unavailable: the stored
        // chunk itself, or a window of it centred on the best line when the
        // chunk is larger than the span limit.
        if (lineCount(range) <= options.maxSpanLines) {
            return [{ ...range, score: anchor.score, reasons: [anchor.reason], symbol: null, truncated: false }];
        }
        const best = bestMatchingLine(lines, range.startLine, range.endLine, anchorTerms);
        const start = Math.max(range.startLine, Math.min(best - Math.floor(options.maxSpanLines / 2), range.endLine - options.maxSpanLines + 1));
        return [{ startLine: start, endLine: start + options.maxSpanLines - 1, score: anchor.score, reasons: [anchor.reason], symbol: null, truncated: true }];
    }

    const best = bestMatchingLine(lines, range.startLine, range.endLine, anchorTerms);
    const symbol = innermostSymbol(symbols, best);
    if (symbol && lineCount(symbol) <= options.maxSpanLines) {
        return [symbolSpan(symbol, options, total, anchor.score, anchor.reason)];
    }

    // No enclosing symbol, or it is too large: a window, kept inside that symbol.
    const bounds = symbol ? { startLine: symbol.startLine, endLine: symbol.endLine } : { startLine: 1, endLine: total };
    const window = {
        startLine: Math.max(bounds.startLine, best - options.windowRadius),
        endLine: Math.min(bounds.endLine, best + options.windowRadius),
    };
    return [{ ...clamp(window, total), score: anchor.score, reasons: [anchor.reason], symbol: null, truncated: Boolean(symbol) }];
}

/**
 * Merges overlapping or adjacent spans when the result still fits; otherwise
 * trims the lower-scored span so no line appears twice. Deterministic.
 */
export function mergeSpans(spans: readonly Span[], maxSpanLines: number): Span[] {
    const sorted = [...spans].sort((left, right) => left.startLine - right.startLine || right.endLine - left.endLine);
    const result: Span[] = [];

    for (const span of sorted) {
        const previous = result[result.length - 1];
        if (!previous || span.startLine > previous.endLine + 1) {
            result.push({ ...span, reasons: [...span.reasons] });
            continue;
        }

        const merged = { startLine: previous.startLine, endLine: Math.max(previous.endLine, span.endLine) };
        if (lineCount(merged) <= maxSpanLines) {
            const contains = span.endLine <= previous.endLine;
            result[result.length - 1] = {
                ...merged,
                score: Math.max(previous.score, span.score),
                reasons: [...new Set([...previous.reasons, ...span.reasons])],
                symbol: contains ? previous.symbol : previous.symbol === span.symbol ? previous.symbol : null,
                truncated: previous.truncated || span.truncated,
            };
            continue;
        }

        // Too large to merge: keep the higher-scored span whole, trim the other.
        if (span.score > previous.score) {
            const trimmedPrevious = { ...previous, endLine: span.startLine - 1 };
            if (trimmedPrevious.endLine >= trimmedPrevious.startLine) result[result.length - 1] = trimmedPrevious;
            else result.pop();
            result.push({ ...span, reasons: [...span.reasons] });
        } else if (span.endLine > previous.endLine) {
            result.push({ ...span, startLine: previous.endLine + 1, reasons: [...span.reasons] });
        }
    }

    return result;
}

export function deriveSpans(input: {
    lines: readonly string[];
    symbols: readonly SpanSymbol[];
    anchors: readonly SpanAnchor[];
    terms: readonly string[];
    options?: SpanOptions;
}): Span[] {
    const options = input.options ?? DEFAULT_SPAN_OPTIONS;
    const spans = input.anchors.flatMap((anchor) => anchorToSpans(anchor, input.lines, input.symbols, input.terms, options));
    return mergeSpans(spans, options.maxSpanLines).sort(
        (left, right) => right.score - left.score || left.startLine - right.startLine
    );
}

export function spanText(lines: readonly string[], span: { startLine: number; endLine: number }): string {
    return lines.slice(span.startLine - 1, span.endLine).join('\n');
}

export function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}
