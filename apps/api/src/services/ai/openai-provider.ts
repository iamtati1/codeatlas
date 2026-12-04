import OpenAI, {
    APIConnectionError,
    APIConnectionTimeoutError,
    APIError,
    APIUserAbortError,
    RateLimitError,
} from 'openai';
import { buildPrompt } from './prompt.js';
import { ProviderError, type AnswerProvider, type AnswerRequest, type ProviderEvent } from './provider.js';

/**
 * OpenAI adapter for the provider boundary (`CODEATLAS_AI_PROVIDER=openai`).
 *
 * It sends only what the answer service hands it: the prompt built by
 * `buildPrompt` from the question, the retrieved evidence and short history.
 * It streams text back. Citation markers in that text are validated by the
 * answer service against the evidence it sent; this adapter adds nothing.
 *
 * Secrets: the API key is passed to the SDK client and nowhere else. Errors
 * are mapped to fixed ProviderError codes; OpenAI's error text is never
 * passed on (it can echo the prompt), and the server log gets only the HTTP
 * status and OpenAI's short error code.
 */

/** OpenAI's public API. Pinned so an OPENAI_BASE_URL in the environment cannot redirect the key. */
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

/** Upper bound on generated tokens for one answer (reasoning models count reasoning tokens here too). */
export const OPENAI_MAX_COMPLETION_TOKENS = 8_000;

/** The subset of the SDK client this adapter uses; tests pass a fake. */
export interface ChatCompletionsClient {
    chat: {
        completions: {
            create(
                body: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
                options: { signal: AbortSignal }
            ): PromiseLike<AsyncIterable<OpenAI.Chat.ChatCompletionChunk>>;
        };
    };
}

export interface OpenAiProviderOptions {
    apiKey: string;
    model: string;
    /** Request timeout for the SDK; the answer service also bounds the whole answer. */
    timeoutMs: number;
    /** Injected in tests. Defaults to the official SDK client. */
    client?: ChatCompletionsClient;
    /** Injected in tests to mock HTTP under the real SDK client. Defaults to global fetch. */
    fetch?: typeof fetch;
    log?: Pick<Console, 'error'>;
}

export function createOpenAiProvider(options: OpenAiProviderOptions): AnswerProvider {
    const client: ChatCompletionsClient =
        options.client ??
        new OpenAI({
            apiKey: options.apiKey,
            baseURL: OPENAI_BASE_URL,
            timeout: options.timeoutMs,
            // One retry for transient failures; the answer timeout still bounds the total.
            maxRetries: 1,
            // The SDK's own logging could include request details.
            logLevel: 'off',
            ...(options.fetch ? { fetch: options.fetch } : {}),
        });
    const log = options.log ?? console;

    return {
        name: 'openai',
        async *stream(request: AnswerRequest, { signal }: { signal: AbortSignal }): AsyncIterable<ProviderEvent> {
            const prompt = buildPrompt(request);
            let produced = false;
            try {
                const stream = await client.chat.completions.create(
                    {
                        model: options.model,
                        stream: true,
                        stream_options: { include_usage: true },
                        max_completion_tokens: OPENAI_MAX_COMPLETION_TOKENS,
                        messages: [
                            { role: 'system', content: prompt.system },
                            { role: 'user', content: prompt.user },
                        ],
                    },
                    { signal }
                );
                for await (const chunk of stream) {
                    if (signal.aborted) throw signal.reason;
                    for (const choice of chunk.choices ?? []) {
                        const text = choice.delta?.content;
                        if (text) {
                            produced = true;
                            yield { type: 'text', text };
                        }
                        if (choice.finish_reason === 'content_filter') {
                            throw new ProviderError('invalid_response', 'content_filter');
                        }
                    }
                    if (chunk.usage) {
                        yield { type: 'usage', inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
                    }
                }
            } catch (error) {
                throw toProviderError(error, signal, log);
            }
            if (!produced) throw new ProviderError('invalid_response', 'empty');
        },
    };
}

const safeCode = (value: unknown) => (typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value) ? value : null);

/**
 * Maps SDK and network failures to ProviderError codes. Cancellation and the
 * answer timeout are rethrown as the signal's reason so the answer service
 * can tell them apart. Nothing from the error's message reaches the client.
 */
export function toProviderError(error: unknown, signal: AbortSignal, log: Pick<Console, 'error'>): unknown {
    if (error instanceof ProviderError) return error;
    if (signal.aborted) return signal.reason;
    if (error instanceof APIUserAbortError) return new ProviderError('cancelled', 'cancelled');
    if (error instanceof APIConnectionTimeoutError) return new ProviderError('timeout', 'timeout');
    if (error instanceof APIConnectionError) {
        log.error('OpenAI request failed: could not connect.');
        return new ProviderError('unavailable', 'connection');
    }
    if (error instanceof RateLimitError) {
        // 429 covers both rate limits and exhausted quota (code insufficient_quota).
        log.error(`OpenAI request failed: status 429${safeCode(error.code) ? ` (${error.code})` : ''}.`);
        return new ProviderError('rate_limited', 'rate_limited');
    }
    if (error instanceof APIError) {
        // 401/403: bad key or no access; 404: unknown model; 400: rejected request; 5xx: outage.
        log.error(`OpenAI request failed: status ${error.status ?? 'unknown'}${safeCode(error.code) ? ` (${error.code})` : ''}.`);
        return new ProviderError('unavailable', 'api_error');
    }
    log.error('OpenAI request failed: unexpected error.');
    return new ProviderError('unknown', 'unknown');
}
