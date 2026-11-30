
import { readFile } from 'node:fs/promises';
import { expect } from 'vitest';
import type { SourceAnalyzer } from '../types.js';
import type { FileAnalysis } from '../types.js';

const FIXTURES_URL = new URL('../../../fixtures/analysis/', import.meta.url);

export function readFixture(relativePath: string): Promise<string> {
    return readFile(new URL(relativePath, FIXTURES_URL), 'utf8');
}

/** Analyzes source and fails the test unless the file was analyzed. */
export async function analyzeSource(
    analyzer: SourceAnalyzer,
    path: string,
    content: string
): Promise<FileAnalysis> {
    const result = await analyzer.analyze({ path, content });

    if (result.status !== 'analyzed') {
        expect.fail(`Expected ${path} to be analyzed, got ${JSON.stringify(result)}`);
    }

    return result.analysis;
}

/** Compact `[qualifiedName, kind, startLine, endLine, exportType]` rows. */
export function symbolTable(analysis: FileAnalysis) {
    return analysis.symbols.map((symbol) => [
        symbol.qualifiedName,
        symbol.kind,
        symbol.range.startLine,
        symbol.range.endLine,
        symbol.exportType,
    ]);
}

export function findSymbol(analysis: FileAnalysis, qualifiedName: string) {
    const symbol = analysis.symbols.find(
        (candidate) => candidate.qualifiedName === qualifiedName
    );

    if (!symbol) {
        expect.fail(`Symbol ${qualifiedName} was not extracted`);
    }

    return symbol;
}
