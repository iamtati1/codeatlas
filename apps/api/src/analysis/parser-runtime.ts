
import { performance } from 'node:perf_hooks';
import { Language, Parser, type Tree } from 'web-tree-sitter';
import { GRAMMAR_FILES, getGrammarPath } from './grammars.js';
import type { LanguageId } from './types.js';

export interface ParseOptions {
    /** Wall-clock budget for the parse step. Must be positive. */
    timeoutMs: number;
    /** Clock override for tests. Defaults to `performance.now`. */
    now?: () => number;
}

export type ParseOutcome<T> =
    | { status: 'parsed'; value: T; parseMs: number }
    | { status: 'timed_out'; parseMs: number };

/** Rejects callbacks that return a Promise or other thenable. */
export type SynchronousResult<T> = T extends PromiseLike<unknown> ? never : T;

let runtimeInitialization: Promise<void> | null = null;

export function assertValidTimeout(timeoutMs: number): void {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new RangeError(
            `timeoutMs must be a finite number greater than 0 (received ${timeoutMs}).`
        );
    }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return (
        (typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        typeof (value as { then?: unknown }).then === 'function'
    );
}

/**
 * Loads the web-tree-sitter WebAssembly module once per process.
 * A failed initialization is not cached, so a later call can retry.
 */
export function initializeParserRuntime(): Promise<void> {
    if (!runtimeInitialization) {
        runtimeInitialization = Parser.init().catch((error: unknown) => {
            runtimeInitialization = null;
            throw error;
        });
    }

    return runtimeInitialization;
}

/**
 * Owns one Parser per language and guarantees that every Tree is deleted.
 *
 * WebAssembly memory is not garbage-collected: a Tree or Parser that is not
 * `delete()`d leaks for the life of the process. Callers never receive a Tree
 * that outlives `withTree`.
 *
 * Reusing a Parser is safe because `withTree` parses and runs the callback
 * synchronously after its last `await`, so two calls cannot interleave on the
 * same Parser.
 */
export class ParserRuntime {
    private readonly languages = new Map<LanguageId, Promise<Language>>();
    private readonly parsers = new Map<LanguageId, Parser>();
    private disposed = false;

    /**
     * Parses `source` and passes the tree to `callback`, then deletes the tree.
     *
     * The callback must be synchronous: the tree is deleted as soon as it
     * returns. Returning a Promise (or any thenable) is a compile-time error
     * and, if forced, a runtime TypeError.
     */
    async withTree<T>(
        languageId: LanguageId,
        source: string,
        options: ParseOptions,
        callback: (tree: Tree, parseMs: number) => SynchronousResult<T>
    ): Promise<ParseOutcome<T>> {
        assertValidTimeout(options.timeoutMs);

        const parser = await this.getParser(languageId);
        const now = options.now ?? (() => performance.now());
        const startedAt = now();
        const deadline = startedAt + options.timeoutMs;
        let timedOut = false;
        let clockFailure: { error: unknown } | null = null;

        let tree: Tree | null;

        try {
            tree = parser.parse(source, null, {
                // web-tree-sitter cancels the parse when this returns true.
                // Its .d.ts declares the return type as void; the runtime
                // reads the boolean (see _tree_sitter_progress_callback).
                progressCallback: () => {
                    // Never throw across the WebAssembly boundary: record the
                    // failure, cancel the parse, and rethrow after cleanup.
                    try {
                        if (now() > deadline) {
                            timedOut = true;
                        }
                    } catch (error) {
                        clockFailure = { error };
                        return true;
                    }

                    return timedOut;
                },
            });
        } catch (error) {
            parser.reset();
            throw error;
        }

        if (tree === null) {
            // A cancelled parse resumes on the next call unless reset.
            parser.reset();

            if (clockFailure) {
                throw (clockFailure as { error: unknown }).error;
            }

            if (timedOut) {
                return { status: 'timed_out', parseMs: now() - startedAt };
            }

            throw new Error(`Parser returned no tree for ${languageId}.`);
        }

        try {
            // The progress callback only runs periodically, so a parse can
            // finish past the deadline without being cancelled. Check again;
            // if this clock read throws, `finally` still deletes the tree.
            const finishedAt = now();
            const parseMs = finishedAt - startedAt;

            if (finishedAt > deadline) {
                return { status: 'timed_out', parseMs };
            }

            const value = callback(tree, parseMs);

            if (isPromiseLike(value)) {
                // The tree is deleted below while the async work may still be
                // using it. Surface the misuse, and keep the abandoned promise
                // from becoming an unhandled rejection.
                value.then(undefined, () => undefined);
                throw new TypeError('ParserRuntime.withTree callback must be synchronous.');
            }

            return { status: 'parsed', value: value as T, parseMs };
        } finally {
            tree.delete();
        }
    }

    /** Deletes all parsers. The runtime cannot be used afterwards. */
    dispose(): void {
        this.disposed = true;

        for (const parser of this.parsers.values()) {
            parser.delete();
        }

        this.parsers.clear();
        this.languages.clear();
    }

    private async getParser(languageId: LanguageId): Promise<Parser> {
        this.assertNotDisposed();

        const language = await this.getLanguage(languageId);

        this.assertNotDisposed();

        let parser = this.parsers.get(languageId);

        if (!parser) {
            parser = new Parser();

            try {
                parser.setLanguage(language);
            } catch (error) {
                parser.delete();
                throw error;
            }

            this.parsers.set(languageId, parser);
        }

        return parser;
    }

    private getLanguage(languageId: LanguageId): Promise<Language> {
        let language = this.languages.get(languageId);

        if (!language) {
            language = initializeParserRuntime()
                .then(() =>
                    Language.load(getGrammarPath(GRAMMAR_FILES[languageId]))
                )
                .catch((error: unknown) => {
                    this.languages.delete(languageId);
                    throw error;
                });

            this.languages.set(languageId, language);
        }

        return language;
    }

    private assertNotDisposed(): void {
        if (this.disposed) {
            throw new Error('ParserRuntime has been disposed.');
        }
    }
}
