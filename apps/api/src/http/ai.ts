import { Router, type RequestHandler } from 'express';
import type { AiRuntime } from '../services/ai/provider.js';
import { HttpError } from './errors.js';

export const AI_DISABLED_MESSAGE =
    'AI features are disabled. CodeAtlas is local-first: no provider is configured, so no repository source is sent anywhere.';

/** `GET /api/v1/ai/status`: whether AI answers are available, without any secrets. */
export function createAiStatusRouter(ai: AiRuntime | null): Router {
    const router = Router();
    router.get('/ai/status', (_request, response) => {
        response.json(
            ai
                ? { enabled: true, provider: ai.provider.name, reason: null }
                : { enabled: false, provider: null, reason: 'not_configured', message: AI_DISABLED_MESSAGE }
        );
    });
    return router;
}

/** Rejects AI-dependent requests with 503 `ai_disabled` when no provider is configured. */
export function requireAi(ai: AiRuntime | null): RequestHandler {
    return (_request, _response, next) => {
        next(ai ? undefined : new HttpError(503, 'ai_disabled', AI_DISABLED_MESSAGE));
    };
}
