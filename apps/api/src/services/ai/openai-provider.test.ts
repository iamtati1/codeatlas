import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiConfig } from '../../config.js';
import { createOpenAiProvider, OPENAI_BASE_URL, OPENAI_MAX_COMPLETION_TOKENS } from './openai-provider.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { ProviderError, normalizeProviderError, type AnswerRequest, type ProviderEvent } from './provider.js';
import { createAiRuntime } from './runtime.js';

/**
 * The real SDK client runs against a mocked fetch: no network, no key, no cost.
 */

const API_KEY = 'sk-test-SECRETSECRETSECRET0123';
const REQUEST: AnswerRequest = {
    question: 'How does authentication work?',
    evidence: [{ id: 'k3f9q', path: 'src/auth/session.ts', startLine: 10, endLine: 27, kind: 'code', text: 'export function createSession() {}' }],
    history: [{ role: 'user', content: 'Earlier question' }],
};

const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-5.4-mini',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
});
const usageChunk = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5.4-mini', choices: [], usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 } };

function sse(events: unknown[], { hangAfter, signal }: { hangAfter?: number; signal?: AbortSignal | null } = {}): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            events.slice(0, hangAfter ?? events.length).forEach((event) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)));
            if (hangAfter !== undefined) {
                signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
                return;
            }
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
        },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function errorResponse(status: number, code: string): Response {
    // OpenAI error messages can echo the key prefix or the prompt; none of it may leak.
    const error = { message: `Incorrect API key provided: ${API_KEY}. Prompt: export function createSession`, type: 'invalid_request_error', code };
    return new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
}

function setup(respond: (url: string, init: RequestInit) => Response | Promise<Response>, model = 'gpt-5.4-mini') {
    const calls: { url: string; init: RequestInit; body: any }[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : null });
        return respond(url, init);
    });
    const log = { error: vi.fn() };
    const provider = createOpenAiProvider({ apiKey: API_KEY, model, timeoutMs: 10_000, fetch: fetchMock as unknown as typeof fetch, log });
    return { provider, calls, log };
}

async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
    const events: ProviderEvent[] = [];
    for await (const event of stream) events.push(event);
    return events;
}

async function failure(stream: AsyncIterable<ProviderEvent>, signal = new AbortController().signal) {
    try {
        await collect(stream);
    } catch (error) {
        return { raw: error, normalized: normalizeProviderError(error, signal) };
    }
    throw new Error('expected the stream to fail');
}

const logged = (log: { error: ReturnType<typeof vi.fn> }) => JSON.stringify(log.error.mock.calls);

afterEach(() => {
    vi.unstubAllEnvs();
});

describe('OpenAI provider', () => {
    it('streams text deltas and usage from the shared prompt, with the key only in the Authorization header', async () => {
        vi.stubEnv('OPENAI_BASE_URL', 'https://attacker.example/v1');
        const { provider, calls, log } = setup(() =>
            sse([chunk({ role: 'assistant', content: '' }), chunk({ content: 'Sessions are created ' }), chunk({ content: 'in createSession [E:k3' }), chunk({ content: 'f9q].' }), chunk({}, 'stop'), usageChunk])
        );

        const events = await collect(provider.stream(REQUEST, { signal: new AbortController().signal }));

        expect(provider.name).toBe('openai');
        expect(events).toEqual([
            { type: 'text', text: 'Sessions are created ' },
            { type: 'text', text: 'in createSession [E:k3' },
            { type: 'text', text: 'f9q].' },
            { type: 'usage', inputTokens: 120, outputTokens: 15 },
        ]);
        expect(calls).toHaveLength(1);
        // Pinned to OpenAI even when OPENAI_BASE_URL points elsewhere.
        expect(calls[0]!.url).toBe(`${OPENAI_BASE_URL}/chat/completions`);
        expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(`Bearer ${API_KEY}`);
        const body = calls[0]!.body;
        expect(body).toMatchObject({ model: 'gpt-5.4-mini', stream: true, stream_options: { include_usage: true }, max_completion_tokens: OPENAI_MAX_COMPLETION_TOKENS });
        expect(body.tools).toBeUndefined();
        expect(body.messages).toHaveLength(2);
        expect(body.messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
        expect(body.messages[1].role).toBe('user');
        expect(body.messages[1].content).toContain('<evidence marker="[E:k3f9q]" path="src/auth/session.ts" lines="10-27" kind="code">');
        expect(body.messages[1].content).toContain('User: Earlier question');
        expect(body.messages[1].content).toMatch(/Question: How does authentication work\?$/);
        expect(JSON.stringify(body)).not.toContain(API_KEY);
        expect(log.error).not.toHaveBeenCalled();
    });

    it('uses the configured model', async () => {
        const { provider, calls } = setup(() => sse([chunk({ content: 'ok' })]), 'gpt-5.4');
        await collect(provider.stream(REQUEST, { signal: new AbortController().signal }));
        expect(calls[0]!.body.model).toBe('gpt-5.4');
    });

    it.each([
        { status: 401, code: 'invalid_api_key', expected: 'unavailable', attempts: 1 },
        { status: 403, code: 'unsupported_country_region_territory', expected: 'unavailable', attempts: 1 },
        { status: 404, code: 'model_not_found', expected: 'unavailable', attempts: 1 },
        { status: 400, code: 'context_length_exceeded', expected: 'unavailable', attempts: 1 },
        { status: 429, code: 'rate_limit_exceeded', expected: 'rate_limited', attempts: 2 },
        { status: 429, code: 'insufficient_quota', expected: 'rate_limited', attempts: 2 },
        { status: 500, code: 'server_error', expected: 'unavailable', attempts: 2 },
    ])('maps HTTP $status ($code) to $expected without leaking the key or the error text', async ({ status, code, expected, attempts }) => {
        const { provider, calls, log } = setup(() => errorResponse(status, code));
        const { raw, normalized } = await failure(provider.stream(REQUEST, { signal: new AbortController().signal }));

        expect(raw).toBeInstanceOf(ProviderError);
        expect(normalized.code).toBe(expected);
        expect(calls).toHaveLength(attempts);
        expect(log.error).toHaveBeenCalledWith(`OpenAI request failed: status ${status} (${code}).`);
        for (const text of [normalized.message, (raw as Error).message, logged(log)]) {
            expect(text).not.toContain(API_KEY);
            expect(text).not.toContain('SECRET');
            expect(text).not.toContain('createSession');
        }
    });

    it('maps network failures to unavailable after one retry', async () => {
        const { provider, calls, log } = setup(() => {
            throw new TypeError(`fetch failed for ${API_KEY}`);
        });
        const { normalized } = await failure(provider.stream(REQUEST, { signal: new AbortController().signal }));
        expect(normalized).toMatchObject({ code: 'unavailable', message: 'The AI provider is unavailable.' });
        expect(calls).toHaveLength(2);
        expect(logged(log)).toBe(JSON.stringify([['OpenAI request failed: could not connect.']]));
    });

    it('stops mid-stream when the answer is cancelled or times out', async () => {
        for (const reason of [new DOMException('client left', 'AbortError'), new DOMException('too slow', 'TimeoutError')]) {
            const controller = new AbortController();
            const { provider, log } = setup((_url, init) => sse([chunk({ content: 'Partial ' }), chunk({ content: 'never' })], { hangAfter: 1, signal: init.signal }));
            const events: ProviderEvent[] = [];
            const run = (async () => {
                for await (const event of provider.stream(REQUEST, { signal: controller.signal })) {
                    events.push(event);
                    controller.abort(reason);
                }
            })();
            const error = await run.then(() => null, (caught: unknown) => caught);
            expect(events).toEqual([{ type: 'text', text: 'Partial ' }]);
            expect(normalizeProviderError(error, controller.signal).code).toBe(reason.name === 'TimeoutError' ? 'timeout' : 'cancelled');
            expect(log.error).not.toHaveBeenCalled();
        }
    });

    it('treats an empty or content-filtered answer as an unusable response', async () => {
        for (const events of [[chunk({}, 'stop'), usageChunk], [chunk({ content: 'Some' }), chunk({}, 'content_filter')]]) {
            const { provider } = setup(() => sse(events));
            const { normalized } = await failure(provider.stream(REQUEST, { signal: new AbortController().signal }));
            expect(normalized).toMatchObject({ code: 'invalid_response', message: 'The AI provider returned an unusable response.' });
        }
    });
});

describe('createAiRuntime', () => {
    const base: AiConfig = { provider: null, timeoutMs: 30_000, openai: null };

    it('returns null when AI is disabled', () => {
        expect(createAiRuntime(base)).toBeNull();
    });

    it('selects the OpenAI provider with the configured timeout, and never falls back', () => {
        const runtime = createAiRuntime({ ...base, provider: 'openai', openai: { apiKey: API_KEY, model: 'gpt-5.4-mini' } });
        expect(runtime?.provider.name).toBe('openai');
        expect(runtime?.timeoutMs).toBe(30_000);
        expect(JSON.stringify(runtime)).not.toContain(API_KEY);
        expect(() => createAiRuntime({ ...base, provider: 'openai', openai: null })).toThrow('OpenAI is selected but not configured.');
    });
});
