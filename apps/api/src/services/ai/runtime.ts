import type { AiConfig } from '../../config.js';
import { createOpenAiProvider, type ChatCompletionsClient } from './openai-provider.js';
import type { AiRuntime } from './provider.js';

/**
 * Builds the AI runtime from validated configuration: null when AI is
 * disabled, otherwise the selected provider. There is no fallback: a
 * configured provider is used or the server does not start.
 */
export function createAiRuntime(config: AiConfig, deps: { openaiClient?: ChatCompletionsClient; fetch?: typeof fetch } = {}): AiRuntime | null {
    switch (config.provider) {
        case null:
            return null;
        case 'openai': {
            if (!config.openai) throw new Error('OpenAI is selected but not configured.');
            const provider = createOpenAiProvider({
                apiKey: config.openai.apiKey,
                model: config.openai.model,
                timeoutMs: config.timeoutMs,
                client: deps.openaiClient,
                fetch: deps.fetch,
            });
            return { provider, timeoutMs: config.timeoutMs };
        }
    }
}
