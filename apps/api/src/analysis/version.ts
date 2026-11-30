
/**
 * Identifies the exact analysis behaviour that produced a set of symbols.
 *
 * Bump EXTRACTOR_REVISION whenever extraction rules change. Runtime and
 * grammar versions must match `grammars/grammars.lock.json`; a test enforces
 * this so a grammar upgrade cannot silently change results under an old
 * version string.
 */
export const EXTRACTOR_REVISION = 1;

export const ANALYSIS_COMPONENT_VERSIONS = {
    runtime: 'web-tree-sitter@0.27.2',
    javascript: 'tree-sitter-javascript@0.25.0',
    typescript: 'tree-sitter-typescript@0.23.2',
} as const;

export const ANALYZER_VERSION = [
    `codeatlas-analysis@${EXTRACTOR_REVISION}`,
    ANALYSIS_COMPONENT_VERSIONS.runtime,
    ANALYSIS_COMPONENT_VERSIONS.javascript,
    ANALYSIS_COMPONENT_VERSIONS.typescript,
].join('+');
