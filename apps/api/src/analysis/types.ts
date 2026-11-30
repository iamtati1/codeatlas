
/**
 * Domain types for static source analysis.
 *
 * The analysis layer is pure: it receives a path and source text and returns
 * plain data. It has no database, HTTP, or GitHub dependencies.
 */

export type LanguageId = 'javascript' | 'typescript' | 'tsx';

/**
 * Mirrors the PostgreSQL `symbol_kind` enum (db/migrations/001_initial_schema.sql).
 * A test asserts the two stay in sync.
 */
export const SYMBOL_KINDS = [
    'function',
    'class',
    'interface',
    'type',
    'variable',
    'method',
    'enum',
    'module',
    'unknown',
] as const;

export type SymbolKind = (typeof SYMBOL_KINDS)[number];

/**
 * Line numbers are 1-based. Columns are 0-based and counted in UTF-16 code
 * units, matching JavaScript string indexing.
 */
export interface SourceRange {
    startLine: number;
    endLine: number;
    startColumn: number;
    endColumn: number;
}

export type ExportType = 'none' | 'named' | 'default';

export type SymbolModifier =
    | 'async'
    | 'generator'
    | 'static'
    | 'abstract'
    | 'readonly'
    | 'declare'
    | 'override'
    | 'get'
    | 'set'
    | 'private'
    | 'protected'
    | 'public'
    | 'const'
    | 'let'
    | 'var'
    | 'field'
    | 'overload'
    | 'commonjs';

export interface ExtractedSymbol {
    /** Short name, e.g. `find`. */
    name: string;
    /** Container-qualified name within the file, e.g. `UserService.find`. */
    qualifiedName: string;
    kind: SymbolKind;
    range: SourceRange;
    /** Declaration header without its body, whitespace-collapsed and bounded. */
    signature: string | null;
    exportType: ExportType;
    modifiers: SymbolModifier[];
}

export type ModuleReferenceKind =
    | 'import'
    | 'export'
    | 'reexport'
    | 'export_all'
    | 'dynamic_import'
    | 'require';

/**
 * One binding in an import or export.
 *
 * `name` is the name on the source side and `alias` is the name it receives
 * on the other side:
 * - `import { a as b } from 'm'` → `{ name: 'a', alias: 'b' }`
 * - `import d from 'm'`          → `{ name: 'default', alias: 'd' }`
 * - `import * as ns from 'm'`    → `{ name: '*', alias: 'ns' }`
 * - `export { a as b }`          → `{ name: 'a', alias: 'b' }`
 * - `export default expr`        → `{ name: 'expr', alias: 'default' }`
 * - `export = x` / `module.exports = x` → `{ name: 'x', alias: 'export=' }`
 */
export interface ModuleBinding {
    name: string;
    alias: string;
    isTypeOnly: boolean;
}

/**
 * Import/export statements that are not themselves declarations.
 * Exported declarations (`export function f`) are reported through
 * `ExtractedSymbol.exportType` instead of a module reference.
 */
export interface ModuleReference {
    kind: ModuleReferenceKind;
    /** Module specifier, or null for a local export or a non-literal specifier. */
    specifier: string | null;
    bindings: ModuleBinding[];
    isTypeOnly: boolean;
    range: SourceRange;
}

export type AnalysisLimit = 'max_symbols';

export interface AnalysisDiagnostics {
    hasSyntaxErrors: boolean;
    /** Counted up to an internal cap; see MAX_COUNTED_SYNTAX_PROBLEMS. */
    errorNodeCount: number;
    missingNodeCount: number;
    parseMs: number;
    limitHit: AnalysisLimit | null;
    /** Declarations inside function bodies that were intentionally not emitted. */
    skippedLocalDeclarations: number;
}

export interface FileAnalysis {
    language: LanguageId;
    symbols: ExtractedSymbol[];
    moduleReferences: ModuleReference[];
    diagnostics: AnalysisDiagnostics;
}

export type SkipReason =
    | 'unsupported_language'
    | 'generated_path'
    | 'minified'
    | 'empty';

export type AnalysisResult =
    | { status: 'analyzed'; analysis: FileAnalysis }
    | { status: 'skipped'; reason: SkipReason; language: LanguageId | null }
    | { status: 'timed_out'; language: LanguageId; parseMs: number }
    /** `language` is null only when the language could not be determined. */
    | { status: 'failed'; language: LanguageId | null; error: string };

export interface AnalyzeFileInput {
    path: string;
    content: string;
}

export interface SourceAnalyzer {
    readonly version: string;
    detectLanguage(path: string): LanguageId | null;
    analyze(input: AnalyzeFileInput): Promise<AnalysisResult>;
    /** Releases parsers held by the analyzer. */
    dispose(): void;
}
