import type { AnswerProvider, AnswerRequest, ProviderEvent } from '../services/ai/provider.js';
import { ProviderError } from '../services/ai/provider.js';

/**
 * Deterministic provider for tests and local verification only. It needs no
 * network or credentials and is never selected by server configuration.
 *
 * Default behavior: one sentence per evidence item (up to three), citing
 * each with its marker, streamed in small chunks so marker splitting across
 * chunks is exercised.
 */

export interface FakeProviderOptions {
    /** Full control over the streamed text. */
    script?: (request: AnswerRequest) => string;
    chunkSize?: number;
    /** Delay between chunks (ms); lets tests cancel mid-stream. */
    delayMs?: number;
    /** Throw this after streaming `failAfterChunks` chunks. */
    failWith?: ProviderError | Error;
    failAfterChunks?: number;
}

export function defaultFakeAnswer(request: AnswerRequest): string {
    const lines = request.evidence.slice(0, 3).map((item) => `${item.path} lines ${item.startLine}–${item.endLine} are relevant [E:${item.id}].`);
    return `Based on the repository evidence:\n${lines.join('\n')}\nThis summary was produced by the fake test provider.`;
}

export function createFakeProvider(options: FakeProviderOptions = {}) {
    const calls: AnswerRequest[] = [];
    const provider: AnswerProvider & { calls: AnswerRequest[] } = {
        name: 'fake',
        calls,
        async *stream(request: AnswerRequest, { signal }: { signal: AbortSignal }): AsyncIterable<ProviderEvent> {
            calls.push(request);
            const text = (options.script ?? defaultFakeAnswer)(request);
            const size = options.chunkSize ?? 7;
            let sent = 0;
            for (let offset = 0; offset < text.length; offset += size) {
                if (signal.aborted) throw signal.reason ?? new Error('aborted');
                if (options.failWith && sent === (options.failAfterChunks ?? 0)) throw options.failWith;
                if (options.delayMs) {
                    await new Promise<void>((resolve, reject) => {
                        const timer = setTimeout(resolve, options.delayMs);
                        signal.addEventListener('abort', () => {
                            clearTimeout(timer);
                            reject(signal.reason ?? new Error('aborted'));
                        }, { once: true });
                    });
                }
                yield { type: 'text', text: text.slice(offset, offset + size) };
                sent++;
            }
            if (options.failWith && sent <= (options.failAfterChunks ?? 0)) throw options.failWith;
            yield { type: 'usage', inputTokens: request.evidence.length * 100, outputTokens: Math.ceil(text.length / 4) };
        },
    };
    return provider;
}
