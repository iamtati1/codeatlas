import { Router, type RequestHandler } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAi } from '../http/ai.js';
import { asyncHandler, parseRequest } from '../http/errors.js';
import { getRequestUser, requireUser } from '../http/identity.js';
import { idOrNotFound, repositoryNotFound } from '../http/params.js';
import { beginAnswer, prepareAnswer, streamAnswer } from '../services/ai/answer-service.js';
import { createConversation, finishTurn, listConversations, loadConversationDetail } from '../services/ai/conversations.js';
import type { AiRuntime } from '../services/ai/provider.js';
import { MAX_QUESTION_LENGTH } from '../services/retrieval/query.js';

/**
 * Repository assistant API.
 *
 *   GET  /repositories/:id/conversations                      list (newest first)
 *   POST /repositories/:id/conversations                      create
 *   GET  /repositories/:id/conversations/:cid                 messages, citations, staleness
 *   POST /repositories/:id/conversations/:cid/messages        ask; answer streams as server-sent events
 *
 * Reading conversations works with AI disabled; asking returns 503
 * `ai_disabled` until a provider is configured.
 *
 * SSE events: `start`, `delta` (text with [[cite:n]] placeholders),
 * `citations` (validated, sent once after the answer), `done`, `error`.
 */

const createBody = z.object({ title: z.string().max(200).optional() }).strict();
const messageBody = z.object({ content: z.string().trim().min(1).max(MAX_QUESTION_LENGTH) }).strict();

const conversationNotFound = 'Conversation not found.';

export function createAssistantRouter({
    pool,
    ai,
    log = console,
    questionLimiter,
    conversationGuard,
}: {
    pool: Pool;
    ai: AiRuntime | null;
    log?: Pick<Console, 'error'>;
    /** Limits questions before any work is done (the public demo); none by default. */
    questionLimiter?: RequestHandler;
    /**
     * Runs before every conversation route and method (the public demo keeps
     * conversations owner-only); none by default.
     */
    conversationGuard?: RequestHandler;
}): Router {
    const router = Router();
    router.use(requireUser);
    if (conversationGuard) router.use('/repositories/:repositoryId/conversations', conversationGuard);

    const ids = (params: Record<string, unknown>) => ({
        repositoryId: idOrNotFound(params.repositoryId, 'repository_not_found', repositoryNotFound().message),
        conversationId: params.conversationId ? idOrNotFound(params.conversationId, 'conversation_not_found', conversationNotFound) : '',
    });

    router.get(
        '/repositories/:repositoryId/conversations',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const { repositoryId } = ids(request.params);
            response.json({ conversations: await listConversations(pool, { userId: user.id, repositoryId }) });
        })
    );

    router.post(
        '/repositories/:repositoryId/conversations',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const { repositoryId } = ids(request.params);
            const { title } = parseRequest(createBody, request.body ?? {});
            response.status(201).json({ conversation: await createConversation(pool, { userId: user.id, repositoryId, title }) });
        })
    );

    router.get(
        '/repositories/:repositoryId/conversations/:conversationId',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const { repositoryId, conversationId } = ids(request.params);
            response.json(await loadConversationDetail(pool, { userId: user.id, repositoryId, conversationId }));
        })
    );

    router.post(
        '/repositories/:repositoryId/conversations/:conversationId/messages',
        requireAi(ai),
        questionLimiter ?? ((_request, _response, next) => next()),
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const { repositoryId, conversationId } = ids(request.params);
            const { content } = parseRequest(messageBody, request.body ?? {});

            // Errors up to here are ordinary JSON errors; streaming starts below.
            const prepared = await prepareAnswer(pool, { userId: user.id, repositoryId, conversationId, question: content });
            const turn = await beginAnswer(pool, ai!, prepared);

            response.status(200);
            response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            response.setHeader('Cache-Control', 'no-cache, no-transform');
            response.setHeader('Connection', 'keep-alive');
            response.setHeader('X-Accel-Buffering', 'no');
            response.flushHeaders();

            const disconnected = new AbortController();
            response.on('close', () => {
                if (!response.writableEnded) disconnected.abort();
            });
            const send = (event: string, data: unknown) => {
                if (!response.writableEnded && !response.destroyed) {
                    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
                }
            };

            try {
                await streamAnswer(
                    pool,
                    ai!,
                    prepared,
                    turn,
                    {
                        start: (data) => send('start', data),
                        delta: (text) => send('delta', { text }),
                        citations: (citations) => send('citations', { citations }),
                        done: (data) => send('done', data),
                        error: (data) => send('error', data),
                    },
                    { signal: disconnected.signal, log }
                );
            } catch (error) {
                // Never log or stream the provider's raw error: it can echo source.
                log.error('Repository answer failed:', error instanceof Error ? error.name : 'unknown error');
                // Never leave the answer `streaming`: that would block the conversation.
                await finishTurn(pool, {
                    assistantMessageId: turn.assistantMessageId,
                    status: 'failed',
                    content: '',
                    errorCode: 'internal_error',
                    citations: [],
                    usage: null,
                }).catch(() => undefined);
                send('error', { code: 'internal_error', message: 'The answer failed.' });
            } finally {
                if (!response.writableEnded) response.end();
            }
        })
    );

    return router;
}
