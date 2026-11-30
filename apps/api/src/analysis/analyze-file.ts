
import type { Node } from 'web-tree-sitter';
import type { LanguageSupport } from './language-support.js';
import {
    detectLanguage,
    isGeneratedPath,
    isLikelyMinified,
} from './language-registry.js';
import { ecmascriptSupport } from './languages/ecmascript/index.js';
import { assertValidTimeout, ParserRuntime } from './parser-runtime.js';
import type {
    AnalysisResult,
    AnalyzeFileInput,
    FileAnalysis,
    LanguageId,
    SourceAnalyzer,
} from './types.js';
import { ANALYZER_VERSION } from './version.js';

export const DEFAULT_PARSE_TIMEOUT_MS = 2_000;
export const MAX_SYMBOLS_PER_FILE = 5_000;
export const MAX_COUNTED_SYNTAX_PROBLEMS = 1_000;

export interface SourceAnalyzerOptions {
    parseTimeoutMs?: number;
    maxSymbolsPerFile?: number;
    /** Clock override for tests. */
    now?: () => number;
    /** Language plug-ins. Defaults to the built-in set. */
    languageSupports?: readonly LanguageSupport[];
    /** Injected runtime; the analyzer will not dispose a runtime it did not create. */
    runtime?: ParserRuntime;
}

export function createSourceAnalyzer(
    options: SourceAnalyzerOptions = {}
): SourceAnalyzer {
    const parseTimeoutMs = options.parseTimeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS;
    const maxSymbols = options.maxSymbolsPerFile ?? MAX_SYMBOLS_PER_FILE;

    // Validate up front: an invalid option would otherwise turn every file
    // into a per-file `failed` result instead of a configuration error.
    assertValidTimeout(parseTimeoutMs);

    if (!Number.isSafeInteger(maxSymbols) || maxSymbols < 1) {
        throw new RangeError(
            `maxSymbolsPerFile must be a positive integer (received ${maxSymbols}).`
        );
    }
    const ownsRuntime = options.runtime === undefined;
    const runtime = options.runtime ?? new ParserRuntime();
    const supports = new Map<LanguageId, LanguageSupport>();

    for (const support of options.languageSupports ?? [ecmascriptSupport]) {
        for (const languageId of support.languages) {
            supports.set(languageId, support);
        }
    }

    async function analyze(input: AnalyzeFileInput): Promise<AnalysisResult> {
        const language = detectLanguage(input.path);
        const support = language ? supports.get(language) : undefined;

        if (!language || !support) {
            return { status: 'skipped', reason: 'unsupported_language', language };
        }

        if (isGeneratedPath(input.path)) {
            return { status: 'skipped', reason: 'generated_path', language };
        }

        if (input.content.trim().length === 0) {
            return { status: 'skipped', reason: 'empty', language };
        }

        if (isLikelyMinified(input.content)) {
            return { status: 'skipped', reason: 'minified', language };
        }

        try {
            const outcome = await runtime.withTree(
                language,
                input.content,
                { timeoutMs: parseTimeoutMs, now: options.now },
                (tree, parseMs): FileAnalysis => {
                    const extraction = support.extract(tree.rootNode, {
                        source: input.content,
                        maxSymbols,
                    });
                    const problems = countSyntaxProblems(tree.rootNode);

                    return {
                        language,
                        symbols: extraction.symbols,
                        moduleReferences: extraction.moduleReferences,
                        diagnostics: {
                            hasSyntaxErrors: tree.rootNode.hasError,
                            errorNodeCount: problems.errors,
                            missingNodeCount: problems.missing,
                            parseMs,
                            limitHit: extraction.limitHit,
                            skippedLocalDeclarations: extraction.skippedLocalDeclarations,
                        },
                    };
                }
            );

            if (outcome.status === 'timed_out') {
                return { status: 'timed_out', language, parseMs: outcome.parseMs };
            }

            return { status: 'analyzed', analysis: outcome.value };
        } catch (error) {
            // One unparseable or unexpected file must not abort a repository
            // run; the caller records the failure and moves on.
            return {
                status: 'failed',
                language,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    return {
        version: ANALYZER_VERSION,
        detectLanguage,
        analyze,
        dispose() {
            if (ownsRuntime) {
                runtime.dispose();
            }
        },
    };
}

/**
 * Counts ERROR and MISSING nodes, descending only into subtrees that
 * contain errors. Iterative to avoid stack overflow on deeply nested input.
 */
export function countSyntaxProblems(root: Node): { errors: number; missing: number } {
    let errors = 0;
    let missing = 0;

    if (!root.hasError) {
        return { errors, missing };
    }

    const stack: Node[] = [root];

    while (stack.length > 0 && errors + missing < MAX_COUNTED_SYNTAX_PROBLEMS) {
        const node = stack.pop()!;

        if (node.isError) {
            errors++;
        } else if (node.isMissing) {
            missing++;
        }

        for (const child of node.children) {
            if (child && (child.hasError || child.isMissing)) {
                stack.push(child);
            }
        }
    }

    return { errors, missing };
}
