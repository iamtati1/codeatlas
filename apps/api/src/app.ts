
import cors from 'cors';
import express from 'express';
import type { Pool } from 'pg';
import { apiNotFoundHandler, createErrorHandler, describeError } from './http/errors.js';
import { createAiStatusRouter } from './http/ai.js';
import {
    createConversationGuard,
    createDemoGate,
    createDemoRouter,
    createIngestionPolicy,
    createQuestionLimiter,
    isAnonymousPublicVisitor,
    type DemoConfig,
} from './http/demo-access.js';
import { createHostGuard, securityHeaders } from './http/host-guard.js';
import { createIdentityMiddleware, type DevelopmentIdentity } from './http/identity.js';
import { serveWebApp } from './http/web-app.js';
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
    /**
     * The password-protected public demo (AUTH_MODE=demo). When set, every
     * /api/v1 route except the demo session routes needs a demo session,
     * ingestion is limited to the allowlist, and questions are rate limited.
     */
    demo?: DemoConfig | null;
    /** Trust X-Forwarded-* from one proxy hop (client IP and HTTPS behind Render). */
    trustProxy?: boolean;
    /** Serve the built web app from this directory (one-origin deployment). */
    webDistDir?: string | null;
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
    demo = null,
    trustProxy = false,
    webDistDir = null,
}: AppOptions) {
    const app = express();
    app.disable('x-powered-by');
    if (trustProxy) app.set('trust proxy', 1);
    const webOrigin = process.env.WEB_ORIGIN ?? 'http://localhost:5173';

    app.use(securityHeaders);

    // Behind a hosting platform's proxy, health checks answer before the Host
    // guard: the platform's checker may not send the public host name, and
    // they reveal nothing. Locally they stay behind the guard like everything else.
    if (trustProxy) registerHealthChecks(app, pool);

    // Reject unknown Host names (DNS rebinding).
    app.use(createHostGuard(allowedHosts));
    if (!trustProxy) registerHealthChecks(app, pool);
    app.use(cors({ origin: webOrigin }));
    app.use(express.json({ limit: '1mb' }));

    app.get('/api/v1', (_request, response) => {
        response.status(200).json({
            name: 'CodeAtlas API',
            version: '0.1.0',
            message: 'Foundation scaffold is running.',
        });
    });

    if (demo) {
        app.use('/api/v1', createDemoRouter(demo), createDemoGate(demo));
    }

    const publicDemo = demo?.access === 'public' ? demo : null;

    app.use('/api/v1', createAiStatusRouter(ai, publicDemo ? (request) => isAnonymousPublicVisitor(publicDemo, request) : undefined));

    app.use(
        '/api/v1',
        createIdentityMiddleware(pool, identity),
        createRepositoryRouter({ pool, onIngestionQueued, ingestionPolicy: demo ? createIngestionPolicy(demo) : undefined }),
        createExplorerRouter({ pool, log, graphStatementTimeoutMs, statementTimeoutMs }),
        createAssistantRouter({
            pool,
            ai,
            log,
            questionLimiter: demo ? createQuestionLimiter(demo.limits) : undefined,
            conversationGuard: publicDemo ? createConversationGuard(publicDemo) : undefined,
        })
    );

    app.use('/api', apiNotFoundHandler);
    if (webDistDir) serveWebApp(app, webDistDir);
    app.use(createErrorHandler(log));

    return app;
}

function registerHealthChecks(app: express.Express, pool: Pool) {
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
}
