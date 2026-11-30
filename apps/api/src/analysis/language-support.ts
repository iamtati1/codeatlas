
import type { Node } from 'web-tree-sitter';
import type {
    AnalysisLimit,
    ExtractedSymbol,
    LanguageId,
    ModuleReference,
} from './types.js';

export interface ExtractionContext {
    source: string;
    maxSymbols: number;
}

export interface ExtractionResult {
    symbols: ExtractedSymbol[];
    moduleReferences: ModuleReference[];
    limitHit: AnalysisLimit | null;
    skippedLocalDeclarations: number;
}

/**
 * A language plug-in. It receives a parsed syntax tree and returns plain
 * data; it must not retain the tree or any Node after returning.
 */
export interface LanguageSupport {
    readonly id: string;
    readonly languages: readonly LanguageId[];
    extract(root: Node, context: ExtractionContext): ExtractionResult;
}
