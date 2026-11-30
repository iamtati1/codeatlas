
import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { SYMBOL_KINDS } from '../analysis/types.js';
import { withReadSnapshot } from '../database/read-snapshot.js';
import { asyncHandler, parseRequest } from '../http/errors.js';
import { getRequestUser, requireUser } from '../http/identity.js';
import { idOrNotFound } from '../http/params.js';
import { parseRepositoryPath } from '../services/explorer-paths.js';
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
export function createExplorerRouter({ pool, log = console }: { pool: Pool; log?: Pick<Console, 'error'> }): Router {
    const router = Router();

    router.use(requireUser);

    function withExplorer<T>(
        repositoryIdParam: unknown,
        ownerUserId: string,
        work: (client: PoolClient, context: ExplorerContext) => Promise<T>
    ) {
        const repositoryId = idOrNotFound(repositoryIdParam, 'repository_not_found', 'Repository not found.');

        return withReadSnapshot(pool, async (client) => {
            const context = await resolveExplorerContext(client, repositoryId, ownerUserId);
            return { snapshot: context.snapshot, ...(await work(client, context)) };
        });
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

    return router;
}
