
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Parser, Tree } from 'web-tree-sitter';
import { ParserRuntime } from './parser-runtime.js';

/** A pathological but valid file large enough to trigger many progress callbacks. */
const LARGE_SOURCE = `const values = [${'1,'.repeat(300_000)}];\n`;

describe('ParserRuntime', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('deletes the tree after the callback returns', async () => {
        const runtime = new ParserRuntime();
        const deleteSpy = vi.spyOn(Tree.prototype, 'delete');

        try {
            const outcome = await runtime.withTree(
                'typescript',
                'let a = 1;',
                { timeoutMs: 1_000 },
                (tree) => tree.rootNode.type
            );

            expect(outcome).toMatchObject({ status: 'parsed', value: 'program' });
            expect(deleteSpy).toHaveBeenCalledTimes(1);
        } finally {
            runtime.dispose();
        }
    });

    it('deletes the tree when the callback throws', async () => {
        const runtime = new ParserRuntime();
        const deleteSpy = vi.spyOn(Tree.prototype, 'delete');

        try {
            await expect(
                runtime.withTree('typescript', 'let a = 1;', { timeoutMs: 1_000 }, () => {
                    throw new Error('extractor bug');
                })
            ).rejects.toThrow('extractor bug');

            expect(deleteSpy).toHaveBeenCalledTimes(1);
        } finally {
            runtime.dispose();
        }
    });

    it('cancels a parse that exceeds its deadline (injected clock)', async () => {
        const runtime = new ParserRuntime();
        const resetSpy = vi.spyOn(Parser.prototype, 'reset');
        let time = 0;

        try {
            const outcome = await runtime.withTree(
                'typescript',
                LARGE_SOURCE,
                {
                    timeoutMs: 50,
                    // Every clock read advances 10 ms, so the deadline passes
                    // after a handful of progress callbacks.
                    now: () => (time += 10),
                },
                () => expect.fail('callback must not run for a cancelled parse')
            );

            expect(outcome.status).toBe('timed_out');
            expect(resetSpy).toHaveBeenCalled();
        } finally {
            runtime.dispose();
        }
    });

    it('times out a parse that finishes after the deadline without a final progress callback', async () => {
        const runtime = new ParserRuntime();
        const deleteSpy = vi.spyOn(Tree.prototype, 'delete');
        const callback = vi.fn(() => 'should not run');
        let calls = 0;

        try {
            const outcome = await runtime.withTree(
                'typescript',
                // Too small to trigger a progress callback, so only the
                // post-parse clock read can observe the deadline.
                'let a = 1;',
                {
                    timeoutMs: 100,
                    // Start reads 0 (within the deadline); every later read is past it.
                    now: () => (calls++ === 0 ? 0 : 1_000),
                },
                callback
            );

            expect(outcome).toEqual({ status: 'timed_out', parseMs: 1_000 });
            expect(callback).not.toHaveBeenCalled();
            expect(deleteSpy).toHaveBeenCalledTimes(1);
        } finally {
            runtime.dispose();
        }
    });

    it('enforces a real wall-clock timeout and stays usable afterwards', async () => {
        const runtime = new ParserRuntime();

        try {
            // Baseline: the same input parses fully when given enough time.
            const complete = await runtime.withTree(
                'typescript',
                LARGE_SOURCE,
                { timeoutMs: 30_000 },
                (tree) => tree.rootNode.hasError
            );

            expect(complete).toMatchObject({ status: 'parsed', value: false });
            expect(complete.parseMs).toBeGreaterThan(5);

            const startedAt = performance.now();
            const cancelled = await runtime.withTree(
                'typescript',
                LARGE_SOURCE,
                { timeoutMs: 1 },
                () => expect.fail('callback must not run for a cancelled parse')
            );
            const elapsed = performance.now() - startedAt;

            expect(cancelled.status).toBe('timed_out');
            expect(elapsed).toBeLessThan(complete.parseMs);

            // The parser was reset: a new document parses from the start.
            const next = await runtime.withTree(
                'typescript',
                'export const ok = true;',
                { timeoutMs: 1_000 },
                (tree) => tree.rootNode.toString()
            );

            expect(next).toMatchObject({ status: 'parsed' });
            expect(next.status === 'parsed' && next.value).toContain('lexical_declaration');
        } finally {
            runtime.dispose();
        }
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
        'rejects timeoutMs %s before parsing',
        async (timeoutMs) => {
            const runtime = new ParserRuntime();
            const parseSpy = vi.spyOn(Parser.prototype, 'parse');

            try {
                await expect(
                    runtime.withTree('typescript', 'let a = 1;', { timeoutMs }, () => null)
                ).rejects.toThrow(RangeError);
                expect(parseSpy).not.toHaveBeenCalled();
            } finally {
                runtime.dispose();
            }
        }
    );

    it('rejects an asynchronous callback and still deletes the tree exactly once', async () => {
        const runtime = new ParserRuntime();
        const deleteSpy = vi.spyOn(Tree.prototype, 'delete');

        try {
            await expect(
                runtime.withTree(
                    'typescript',
                    'let a = 1;',
                    { timeoutMs: 1_000 },
                    // @ts-expect-error withTree requires a synchronous callback.
                    async (tree) => {
                        await Promise.resolve();
                        return tree.rootNode.type;
                    }
                )
            ).rejects.toThrow(TypeError);

            expect(deleteSpy).toHaveBeenCalledTimes(1);
        } finally {
            runtime.dispose();
        }
    });

    it('deletes the tree and stays usable when the clock throws after parsing', async () => {
        const runtime = new ParserRuntime();
        const deleteSpy = vi.spyOn(Tree.prototype, 'delete');
        let calls = 0;

        try {
            await expect(
                runtime.withTree(
                    'typescript',
                    'let a = 1;',
                    {
                        timeoutMs: 1_000,
                        // First read is the start time; the second (after the
                        // parse, which is too small to report progress) fails.
                        now: () => {
                            calls++;
                            if (calls >= 2) {
                                throw new Error('clock failure');
                            }
                            return 0;
                        },
                    },
                    () => expect.fail('callback must not run when timing fails')
                )
            ).rejects.toThrow('clock failure');

            expect(deleteSpy).toHaveBeenCalledTimes(1);

            const next = await runtime.withTree(
                'typescript',
                'let b = 2;',
                { timeoutMs: 1_000 },
                (tree) => tree.rootNode.hasError
            );

            expect(next).toMatchObject({ status: 'parsed', value: false });
        } finally {
            runtime.dispose();
        }
    });

    it('cancels and resets the parser when the clock throws during parsing', async () => {
        const runtime = new ParserRuntime();
        const resetSpy = vi.spyOn(Parser.prototype, 'reset');
        let calls = 0;

        try {
            await expect(
                runtime.withTree(
                    'typescript',
                    LARGE_SOURCE,
                    {
                        timeoutMs: 1_000_000,
                        now: () => {
                            calls++;
                            if (calls >= 3) {
                                throw new Error('clock failure');
                            }
                            return 0;
                        },
                    },
                    () => expect.fail('callback must not run when timing fails')
                )
            ).rejects.toThrow('clock failure');

            expect(resetSpy).toHaveBeenCalled();

            const next = await runtime.withTree(
                'typescript',
                'export const ok = true;',
                { timeoutMs: 1_000 },
                (tree) => tree.rootNode.toString()
            );

            expect(next.status === 'parsed' && next.value).toContain('lexical_declaration');
        } finally {
            runtime.dispose();
        }
    });

    it('serves concurrent requests for several languages correctly', async () => {
        const runtime = new ParserRuntime();
        const inputs = [
            ['javascript', 'const a = <b />;'],
            ['typescript', 'let x: number = 1;'],
            ['tsx', 'const c = <C<T> />;'],
            ['typescript', 'interface I {}'],
            ['javascript', 'export {};'],
        ] as const;

        try {
            const outcomes = await Promise.all(
                inputs.map(([language, source]) =>
                    runtime.withTree(language, source, { timeoutMs: 1_000 }, (tree) =>
                        tree.rootNode.text
                    )
                )
            );

            expect(outcomes.map((outcome) => outcome.status === 'parsed' && outcome.value)).toEqual(
                inputs.map(([, source]) => source)
            );
        } finally {
            runtime.dispose();
        }
    });

    it('deletes every parser on dispose and refuses further use', async () => {
        const runtime = new ParserRuntime();
        const deleteSpy = vi.spyOn(Parser.prototype, 'delete');

        for (const language of ['javascript', 'typescript', 'tsx'] as const) {
            await runtime.withTree(language, 'let a = 1;', { timeoutMs: 1_000 }, () => null);
        }

        runtime.dispose();

        expect(deleteSpy).toHaveBeenCalledTimes(3);
        await expect(
            runtime.withTree('typescript', 'let a = 1;', { timeoutMs: 1_000 }, () => null)
        ).rejects.toThrow('disposed');
    });
});
