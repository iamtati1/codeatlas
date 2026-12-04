
import cors from 'cors';
import express from 'express';
import type { Pool } from 'pg';
import { apiNotFoundHandler, createErrorHandler, describeError } from './http/errors.js';
import { createAiStatusRouter } from './http/ai.js';
import { createHostGuard, securityHeaders } from './http/host-guard.js';
import { createIdentityMiddleware, type DevelopmentIdentity } from './http/identity.js';
import { createAssistantRouter } from './routes/assistant.js';
import { createExplorerRouter } from './routes/explorer.js';
import { createRepositoryRouter } from './routes/repositories.js';
import type { AiRuntime } from './services/ai/provider.js';

interface AppOptions {
    pool: Pool;
    /**
     * The development identity seam (see http/identity.ts). Without it,
     * every repository and ingestion route returns 401.
     */
    identity?: DevelopmentIdentity | null;
    /** Called after an ingestion is queued (wakes the job runner). */
    onIngestionQueued?: () => void;
    log?: Pick<Console, 'error'>;
    /** Per-statement timeout for dependency graph reads (tests lower it). */
    graphStatementTimeoutMs?: number;
    /** AI answers; null (the default) keeps every AI feature disabled. */
    ai?: AiRuntime | null;
    /** Host names accepted besides loopback (CODEATLAS_ALLOWED_HOSTS). */
    allowedHosts?: string[];
    /** Per-statement timeout for explorer reads (tests lower it). */
    statementTimeoutMs?: number;
}

export function createApp({
    pool,
    identity = null,
    onIngestionQueued,
    log = console,
    graphStatementTimeoutMs,
    ai = null,
    allowedHosts = [],
    statementTimeoutMs,
}: AppOptions) {
    const app = express();
    app.disable('x-powered-by');
    const webOrigin = process.env.WEB_ORIGIN ?? 'http://localhost:5173';

    // Before anything else: reject unknown Host names (DNS rebinding).
    app.use(createHostGuard(allowedHosts));
    app.use(securityHeaders);
    app.use(cors({ origin: webOrigin }));
    app.use(express.json({ limit: '1mb' }));

    // API liveness check
    app.get('/api/health', (_request, response) => {
        response.status(200).json({
            status: 'ok',
            service: 'codeatlas-api',
            timestamp: new Date().toISOString(),
        });
    });

    // Database connectivity check
    app.get('/api/health/database', async (_request, response) => {
        try {
            const result = await pool.query(
                'SELECT current_database() AS database'
            );

            response.status(200).json({
                status: 'ok',
                service: 'codeatlas-database',
                database: result.rows[0].database,
            });
        } catch (error) {
            console.error('Database health check failed:', describeError(error));

            response.status(503).json({
                status: 'error',
                service: 'codeatlas-database',
                message: 'Database connection unavailable.',
            });
        }
    });

    app.get('/api/v1', (_request, response) => {
        response.status(200).json({
            name: 'CodeAtlas API',
            version: '0.1.0',
            message: 'Foundation scaffold is running.',
        });
    });

    app.use('/api/v1', createAiStatusRouter(ai));

    app.use(
        '/api/v1',
        createIdentityMiddleware(pool, identity),
        createRepositoryRouter({ pool, onIngestionQueued }),
        createExplorerRouter({ pool, log, graphStatementTimeoutMs, statementTimeoutMs }),
        createAssistantRouter({ pool, ai, log })
    );

    app.use('/api', apiNotFoundHandler);
    app.use(createErrorHandler(log));

    return app;
}
