/**
 * Provider boundary for AI-generated answers.
 *
 * The provider receives only the question, bounded evidence chosen by
 * deterministic retrieval, and short conversation history. It returns text
 * that refers to evidence by opaque marker ids (e.g. `[E:k3f9q]`). It never
 * supplies citation metadata: the server maps markers back to the evidence
 * it sent, and drops any marker it did not send.
 *
 * Adapters: OpenAI (openai-provider.ts), selected by CODEATLAS_AI_PROVIDER
 * (see config.ts and runtime.ts). AI is disabled unless one is configured.
 * Tests use the fake provider in test-support.
 */

export interface EvidenceForModel {
    /** Opaque, request-scoped marker id. */
    id: string;
    path: string;
    startLine: number;
    endLine: number;
    kind: 'code' | 'docs';
    text: string;
}

export interface AnswerRequest {
    question: string;
    evidence: EvidenceForModel[];
    /** Recent turns, oldest first, already stripped of citation markers. */
    history: { role: 'user' | 'assistant'; content: string }[];
}

export type ProviderEvent =
    | { type: 'text'; text: string }
    | { type: 'usage'; inputTokens?: number; outputTokens?: number };

export interface AnswerProvider {
    readonly name: string;
    /** Streams the answer. Must stop promptly when `signal` aborts. */
    stream(request: AnswerRequest, options: { signal: AbortSignal }): AsyncIterable<ProviderEvent>;
}

export type ProviderErrorCode = 'cancelled' | 'timeout' | 'rate_limited' | 'unavailable' | 'invalid_response' | 'unknown';

export class ProviderError extends Error {
    constructor(
        readonly code: ProviderErrorCode,
        message: string
    ) {
        super(message);
        this.name = 'ProviderError';
    }
}

const SAFE_MESSAGES: Record<ProviderErrorCode, string> = {
    cancelled: 'The answer was cancelled.',
    timeout: 'The AI provider took too long to answer.',
    rate_limited: 'The AI provider is rate limiting requests. Try again later.',
    unavailable: 'The AI provider is unavailable.',
    invalid_response: 'The AI provider returned an unusable response.',
    unknown: 'The AI provider failed.',
};

/**
 * Maps anything a provider throws to a ProviderError with a fixed, safe
 * message. Provider error text is never passed through: it can echo the
 * prompt, which contains repository source.
 */
export function normalizeProviderError(error: unknown, signal: { aborted: boolean; reason?: unknown }): ProviderError {
    if (error instanceof ProviderError) {
        return new ProviderError(error.code, SAFE_MESSAGES[error.code]);
    }
    if (signal.aborted) {
        const timedOut = (signal.reason as { name?: string } | undefined)?.name === 'TimeoutError';
        return new ProviderError(timedOut ? 'timeout' : 'cancelled', SAFE_MESSAGES[timedOut ? 'timeout' : 'cancelled']);
    }
    return new ProviderError('unknown', SAFE_MESSAGES.unknown);
}

export interface AiRuntime {
    provider: AnswerProvider;
    timeoutMs: number;
}
