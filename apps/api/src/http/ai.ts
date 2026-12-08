import { Router, type Request, type RequestHandler } from 'express';
import type { AiRuntime } from '../services/ai/provider.js';
import { HttpError } from './errors.js';

export const AI_DISABLED_MESSAGE =
    'AI features are disabled. CodeAtlas is local-first: no provider is configured, so no repository source is sent anywhere.';

export const AI_PUBLIC_DEMO_MESSAGE =
    'CodeAtlas includes an AI assistant that answers from the repository’s own code with cited sources. It is turned off in this public demo, so anonymous visits cannot run up API costs.';

/**
 * `GET /api/v1/ai/status`: whether AI answers are available, without any
 * secrets. `offForRequest` marks requests that may not ask questions even
 * though a provider is configured (anonymous visitors to the public demo).
 */
export function createAiStatusRouter(ai: AiRuntime | null, offForRequest?: (request: Request) => boolean): Router {
    const router = Router();
    router.get('/ai/status', (request, response) => {
        if (!ai) {
            response.json({ enabled: false, provider: null, reason: 'not_configured', message: AI_DISABLED_MESSAGE });
            return;
        }
        if (offForRequest?.(request)) {
            response.json({ enabled: false, provider: null, reason: 'public_demo', message: AI_PUBLIC_DEMO_MESSAGE });
            return;
        }
        response.json({ enabled: true, provider: ai.provider.name, reason: null });
    });
    return router;
}

/** Rejects AI-dependent requests with 503 `ai_disabled` when no provider is configured. */
export function requireAi(ai: AiRuntime | null): RequestHandler {
    return (_request, _response, next) => {
        next(ai ? undefined : new HttpError(503, 'ai_disabled', AI_DISABLED_MESSAGE));
    };
}
