import { compareBytes } from '../dependency-graph.js';

/**
 * Context budget: bounds how much evidence reaches the answer step.
 * Code evidence fills the main budget in score order; documentation has its
 * own small quota so a long README cannot crowd out source code.
 */

export interface BudgetedItem {
    path: string;
    fileId: string;
    kind: 'code' | 'docs';
    startLine: number;
    endLine: number;
    text: string;
    score: number;
    truncated: boolean;
}

export interface ContextBudget {
    maxEvidence: number;
    maxPerFile: number;
    maxChars: number;
    maxDocs: number;
    maxDocChars: number;
    /** A trimmed span must keep at least this many lines, or it is dropped. */
    minTrimLines: number;
}

export const DEFAULT_BUDGET: ContextBudget = {
    maxEvidence: 12,
    maxPerFile: 3,
    maxChars: 16_000,
    maxDocs: 2,
    maxDocChars: 4_000,
    minTrimLines: 8,
};

export function orderEvidence<T extends BudgetedItem>(items: readonly T[]): T[] {
    return [...items].sort(
        (left, right) =>
            right.score - left.score || compareBytes(left.path, right.path) || left.startLine - right.startLine
    );
}

/** Keeps as many whole lines from the start as fit in `maxChars`. */
function trimToChars<T extends BudgetedItem>(item: T, maxChars: number): T | null {
    const lines = item.text.split('\n');
    const kept: string[] = [];
    let length = 0;
    for (const line of lines) {
        const added = (kept.length ? 1 : 0) + line.length;
        if (length + added > maxChars) break;
        kept.push(line);
        length += added;
    }
    if (kept.length === 0) return null;
    return { ...item, text: kept.join('\n'), endLine: item.startLine + kept.length - 1, truncated: true };
}

export function applyBudget<T extends BudgetedItem>(
    items: readonly T[],
    budget: ContextBudget = DEFAULT_BUDGET
): { selected: T[]; dropped: number; trimmed: number } {
    const selected: T[] = [];
    const perFile = new Map<string, number>();
    let chars = 0;
    let docChars = 0;
    let docs = 0;
    let dropped = 0;
    let trimmed = 0;

    const ordered = [...orderEvidence(items.filter((item) => item.kind === 'code')), ...orderEvidence(items.filter((item) => item.kind === 'docs'))];

    for (const item of ordered) {
        const fileCount = perFile.get(item.fileId) ?? 0;
        const isDoc = item.kind === 'docs';
        if (selected.length >= budget.maxEvidence || fileCount >= budget.maxPerFile || (isDoc && docs >= budget.maxDocs)) {
            dropped++;
            continue;
        }

        const remaining = Math.min(budget.maxChars - chars, isDoc ? budget.maxDocChars - docChars : Infinity);
        let candidate: T | null = item;
        if (item.text.length > remaining) {
            candidate = trimToChars(item, remaining);
            if (!candidate || candidate.endLine - candidate.startLine + 1 < budget.minTrimLines) {
                dropped++;
                continue;
            }
            trimmed++;
        }

        selected.push(candidate);
        perFile.set(item.fileId, fileCount + 1);
        chars += candidate.text.length;
        if (isDoc) {
            docs++;
            docChars += candidate.text.length;
        }
    }

    return { selected, dropped, trimmed };
}
