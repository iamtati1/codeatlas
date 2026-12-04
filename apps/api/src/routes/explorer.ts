
import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { SYMBOL_KINDS } from '../analysis/types.js';
import { buildArchitectureSummary, loadArchitectureSummary } from '../services/architecture-queries.js';
import { withReadSnapshot } from '../database/read-snapshot.js';
import { asyncHandler, HttpError, parseRequest } from '../http/errors.js';
import { getRequestUser, requireUser } from '../http/identity.js';
import { idOrNotFound } from '../http/params.js';
import {
    buildDependencyOverview,
    buildFileDependencies,
    loadDependencyOverview,
    loadFileDependencies,
} from '../services/dependency-queries.js';
import { parseRepositoryPath } from '../services/explorer-paths.js';
import { MAX_QUESTION_LENGTH } from '../services/retrieval/query.js';
import { retrieveEvidence } from '../services/retrieval/retrieve.js';
import {
    getFileContent,
    getFileDetail,
    listDirectory,
    resolveExplorerContext,
    searchSymbols,
    type ExplorerContext,
} from '../services/explorer-queries.js';

const treeQuery = z.object({
    path: z.unknown().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
    cursor: z.string().min(1).max(2_000).optional(),
});

const fileQuery = z.object({ path: z.unknown() });

const evidenceQuery = z.object({ q: z.string().trim().min(1).max(MAX_QUESTION_LENGTH) });

const symbolQuery = z.object({
    q: z.string().trim().max(200).default(''),
    kind: z.enum(SYMBOL_KINDS).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(2_000).optional(),
});

/**
 * Repository explorer (read-only). Every request resolves the owner's
 * repository and its latest successful run, then reads inside one
 * REPEATABLE READ snapshot, so a response never mixes analysis runs.
 */
/** Default per-statement limit for dependency graph reads. */
export const GRAPH_STATEMENT_TIMEOUT_MS = 5_000;
/** Bound for every other explorer read (tree, file, symbols, search, …). */
export const EXPLORER_STATEMENT_TIMEOUT_MS = 5_000;

const QUERY_CANCELED = '57014';

interface ExplorerRouterOptions {
    pool: Pool;
    log?: Pick<Console, 'error'>;
    /** Per-statement timeout for dependency graph reads. */
    graphStatementTimeoutMs?: number;
    statementTimeoutMs?: number;
}

export function createExplorerRouter({
    pool,
    log = console,
    graphStatementTimeoutMs = GRAPH_STATEMENT_TIMEOUT_MS,
    statementTimeoutMs = EXPLORER_STATEMENT_TIMEOUT_MS,
}: ExplorerRouterOptions): Router {
    const router = Router();

    router.use(requireUser);

    /**
     * One pinned snapshot read with a statement timeout, so a slow query
     * cannot hold a pooled connection indefinitely.
     */
    function readSnapshot<T>(
        repositoryIdParam: unknown,
        ownerUserId: string,
        timeoutMs: number,
        work: (client: PoolClient, context: ExplorerContext) => Promise<T>
    ) {
        const repositoryId = idOrNotFound(repositoryIdParam, 'repository_not_found', 'Repository not found.');
        const timeout = Math.max(1, Math.floor(timeoutMs));

        return withReadSnapshot(pool, async (client) => {
            await client.query(`SET LOCAL statement_timeout = ${timeout}`);
            const context = await resolveExplorerContext(client, repositoryId, ownerUserId);
            return { snapshot: context.snapshot, ...(await work(client, context)) };
        });
    }

    async function withExplorer<T>(
        repositoryIdParam: unknown,
        ownerUserId: string,
        work: (client: PoolClient, context: ExplorerContext) => Promise<T>
    ) {
        try {
            return await readSnapshot(repositoryIdParam, ownerUserId, statementTimeoutMs, work);
        } catch (error) {
            if ((error as { code?: unknown }).code === QUERY_CANCELED) {
                throw new HttpError(503, 'query_timeout', 'This request took too long to load. Try again, or narrow it.');
            }
            throw error;
        }
    }

    router.get(
        '/repositories/:repositoryId/tree',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const query = parseRequest(treeQuery, request.query);
            const path = parseRepositoryPath(query.path, { allowRoot: true });

            response.json(
                await withExplorer(request.params.repositoryId, user.id, (client, context) =>
                    listDirectory(client, context, path, { limit: query.limit, cursor: query.cursor })
                )
            );
        })
    );

    router.get(
        '/repositories/:repositoryId/files',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const path = parseRepositoryPath(parseRequest(fileQuery, request.query).path, { allowRoot: false });

            response.json(
                await withExplorer(request.params.repositoryId, user.id, (client, context) =>
                    getFileDetail(client, context, path)
                )
            );
        })
    );

    router.get(
        '/repositories/:repositoryId/files/content',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const path = parseRepositoryPath(parseRequest(fileQuery, request.query).path, { allowRoot: false });

            response.json(
                await withExplorer(request.params.repositoryId, user.id, (client, context) =>
                    getFileContent(client, context, path, log)
                )
            );
        })
    );

    router.get(
        '/repositories/:repositoryId/symbols',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const query = parseRequest(symbolQuery, request.query);

            response.json(
                await withExplorer(request.params.repositoryId, user.id, (client, context) =>
                    searchSymbols(client, context, {
                        query: query.q,
                        kind: query.kind,
                        limit: query.limit,
                        cursor: query.cursor,
                    })
                )
            );
        })
    );

    /**
     * Graph reads: same snapshot rules as the explorer, plus a statement
     * timeout so one large repository cannot hold a pooled connection.
     * Raw rows are returned; callers compute cycles after the transaction.
     */
    async function withDependencyGraph<T>(
        repositoryIdParam: unknown,
        ownerUserId: string,
        load: (client: PoolClient, context: ExplorerContext) => Promise<T>
    ) {
        try {
            return await readSnapshot(repositoryIdParam, ownerUserId, graphStatementTimeoutMs, async (client, context) => ({
                raw: await load(client, context),
            }));
        } catch (error) {
            if ((error as { code?: unknown }).code === QUERY_CANCELED) {
                throw new HttpError(503, 'graph_timeout', 'The dependency graph took too long to load. Try again, or focus on one file.');
            }
            throw error;
        }
    }

    router.get(
        '/repositories/:repositoryId/dependencies',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const { snapshot, raw } = await withDependencyGraph(request.params.repositoryId, user.id, loadDependencyOverview);
            response.json({ snapshot, ...buildDependencyOverview(raw) });
        })
    );

    router.get(
        '/repositories/:repositoryId/dependencies/file',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const path = parseRepositoryPath(parseRequest(fileQuery, request.query).path, { allowRoot: false });
            const { snapshot, raw } = await withDependencyGraph(request.params.repositoryId, user.id, (client, context) =>
                loadFileDependencies(client, context, path)
            );
            response.json({ snapshot, ...buildFileDependencies(raw) });
        })
    );

    // Deterministic retrieval only (no AI): which source would answer `q`.
    router.get(
        '/repositories/:repositoryId/evidence',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const { q } = parseRequest(evidenceQuery, request.query);
            const { snapshot, raw } = await withDependencyGraph(request.params.repositoryId, user.id, (client, context) =>
                retrieveEvidence(client, context, q)
            );
            response.json({ snapshot, ...raw });
        })
    );

    router.get(
        '/repositories/:repositoryId/architecture',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const { snapshot, raw } = await withDependencyGraph(request.params.repositoryId, user.id, async (client, context) => ({
                context,
                summary: await loadArchitectureSummary(client, context),
            }));
            response.json({ snapshot, ...buildArchitectureSummary(raw.summary, raw.context) });
        })
    );

    return router;
}
