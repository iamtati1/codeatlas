
import { Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { asyncHandler, HttpError, parseRequest } from '../http/errors.js';
import { getRequestUser, requireUser } from '../http/identity.js';
import {
    enqueueIngestion,
    getJobForOwner,
    IngestionInProgressError,
    listRecentJobsForOwner,
    type IngestionJob,
} from '../services/ingestion-jobs.js';
import {
    getRepositoryForOwner,
    listRepositoriesForOwner,
    type RepositorySummary,
} from '../services/repository-queries.js';

export interface RepositoryRouterOptions {
    pool: Pool;
    /** Called after a job is queued, so the runner can start it immediately. */
    onIngestionQueued?: () => void;
}

/** GitHub account names: alphanumerics and single hyphens, up to 39 characters. */
const githubOwner = z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/, 'Not a valid GitHub owner name.');

/** GitHub repository names: letters, digits, `.`, `_`, `-`; up to 100 characters. */
const githubRepo = z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{1,100}$/, 'Not a valid GitHub repository name.')
    .refine((name) => name !== '.' && name !== '..', 'Not a valid GitHub repository name.');

const ingestionRequest = z.object({ owner: githubOwner, repo: githubRepo }).strict();
const listJobsQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) });

/** Ids that are not UUIDs cannot exist: answer 404, not 400 or 500. */
function idOrNotFound(value: unknown, code: string, message: string): string {
    const parsed = z.uuid().safeParse(value);

    if (!parsed.success) {
        throw new HttpError(404, code, message);
    }

    return parsed.data;
}

const repositoryNotFound = () => new HttpError(404, 'repository_not_found', 'Repository not found.');

export function toJobResponse(job: IngestionJob) {
    return {
        id: job.id,
        status: job.status,
        phase: job.phase,
        progress: job.progress,
        owner: job.githubOwner,
        repo: job.githubRepo,
        repositoryId: job.repositoryId,
        analysisRunId: job.analysisRunId,
        errorSummary: job.errorSummary,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        updatedAt: job.updatedAt,
    };
}

function toRepositoryResponse(repository: RepositorySummary) {
    return {
        ...repository,
        activeJob: repository.activeJob ? toJobResponse(repository.activeJob) : null,
    };
}

export function createRepositoryRouter({ pool, onIngestionQueued }: RepositoryRouterOptions): Router {
    const router = Router();

    router.use(requireUser);

    async function queue(ownerUserId: string, owner: string, repo: string, repositoryId: string | null) {
        try {
            const job = await enqueueIngestion(pool, { ownerUserId, owner, repo, repositoryId });
            onIngestionQueued?.();
            return job;
        } catch (error) {
            if (error instanceof IngestionInProgressError) {
                throw new HttpError(409, 'ingestion_in_progress', error.message, { jobId: error.jobId });
            }
            throw error;
        }
    }

    router.post(
        '/repositories/ingestions',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const body = parseRequest(ingestionRequest, request.body);
            const job = await queue(user.id, body.owner, body.repo, null);

            response.status(202).json({ job: toJobResponse(job) });
        })
    );

    router.post(
        '/repositories/:repositoryId/ingestions',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const repositoryId = idOrNotFound(request.params.repositoryId, 'repository_not_found', 'Repository not found.');
            const repository = await getRepositoryForOwner(pool, repositoryId, user.id);

            if (!repository) {
                throw repositoryNotFound();
            }

            const [owner, repo] = repository.fullName.split('/');
            const job = await queue(user.id, owner!, repo!, repository.id);

            response.status(202).json({ job: toJobResponse(job) });
        })
    );

    router.get(
        '/repositories',
        asyncHandler(async (_request, response) => {
            const user = getRequestUser(response);
            const repositories = await listRepositoriesForOwner(pool, user.id);

            response.json({ repositories: repositories.map(toRepositoryResponse) });
        })
    );

    router.get(
        '/repositories/:repositoryId',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const repositoryId = idOrNotFound(request.params.repositoryId, 'repository_not_found', 'Repository not found.');
            const repository = await getRepositoryForOwner(pool, repositoryId, user.id);

            if (!repository) {
                throw repositoryNotFound();
            }

            response.json(toRepositoryResponse(repository));
        })
    );

    router.get(
        '/ingestions',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const { limit } = parseRequest(listJobsQuery, request.query);
            const jobs = await listRecentJobsForOwner(pool, user.id, limit);

            response.json({ jobs: jobs.map(toJobResponse) });
        })
    );

    router.get(
        '/ingestions/:jobId',
        asyncHandler(async (request, response) => {
            const user = getRequestUser(response);
            const jobId = idOrNotFound(request.params.jobId, 'ingestion_not_found', 'Ingestion not found.');
            const job = await getJobForOwner(pool, jobId, user.id);

            if (!job) {
                throw new HttpError(404, 'ingestion_not_found', 'Ingestion not found.');
            }

            response.json({ job: toJobResponse(job) });
        })
    );

    return router;
}
