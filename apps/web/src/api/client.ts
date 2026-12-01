import type {
  ArchitectureOverview,
  DependencyOverview,
  DirectoryListing,
  FileDependencies,
  FileContent,
  FileDetail,
  IngestionJob,
  Repository,
  SymbolSearchPage,
} from './types';

export const API_URL = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';

/** An API failure with the server's error code (or `network_error`). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;

  try {
    response = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Could not reach the CodeAtlas API.');
  }

  const body = (await response.json().catch(() => null)) as
    | { error?: { code?: string; message?: string; details?: unknown } }
    | null;

  if (!response.ok) {
    throw new ApiError(
      response.status,
      body?.error?.code ?? 'http_error',
      body?.error?.message ?? `The request failed with status ${response.status}.`,
      body?.error?.details
    );
  }

  return body as T;
}

export const api = {
  listRepositories: () => request<{ repositories: Repository[] }>('/api/v1/repositories'),

  getRepository: (repositoryId: string) =>
    request<Repository>(`/api/v1/repositories/${encodeURIComponent(repositoryId)}`),

  queueIngestion: (input: { owner: string; repo: string }) =>
    request<{ job: IngestionJob }>('/api/v1/repositories/ingestions', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  reingestRepository: (repositoryId: string) =>
    request<{ job: IngestionJob }>(`/api/v1/repositories/${encodeURIComponent(repositoryId)}/ingestions`, {
      method: 'POST',
    }),

  getIngestion: (jobId: string) => request<{ job: IngestionJob }>(`/api/v1/ingestions/${encodeURIComponent(jobId)}`),

  listIngestions: (limit = 20) => request<{ jobs: IngestionJob[] }>(`/api/v1/ingestions?limit=${limit}`),

  getTree: (repositoryId: string, path: string, cursor?: string) =>
    request<DirectoryListing>(repositoryPath(repositoryId, '/tree', { path: path || undefined, cursor })),

  getFile: (repositoryId: string, path: string) =>
    request<FileDetail>(repositoryPath(repositoryId, '/files', { path })),

  getFileContent: (repositoryId: string, path: string) =>
    request<FileContent>(repositoryPath(repositoryId, '/files/content', { path })),

  getArchitecture: (repositoryId: string) =>
    request<ArchitectureOverview>(repositoryPath(repositoryId, '/architecture', {})),

  getDependencyOverview: (repositoryId: string) =>
    request<DependencyOverview>(repositoryPath(repositoryId, '/dependencies', {})),

  getFileDependencies: (repositoryId: string, path: string) =>
    request<FileDependencies>(repositoryPath(repositoryId, '/dependencies/file', { path })),

  searchSymbols: (repositoryId: string, query: { q?: string; kind?: string; cursor?: string; limit?: number }) =>
    request<SymbolSearchPage>(
      repositoryPath(repositoryId, '/symbols', {
        q: query.q || undefined,
        kind: query.kind || undefined,
        cursor: query.cursor,
        limit: query.limit === undefined ? undefined : String(query.limit),
      })
    ),
};

function repositoryPath(repositoryId: string, suffix: string, query: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      search.set(key, value);
    }
  }
  const queryString = search.toString();
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}${suffix}${queryString ? `?${queryString}` : ''}`;
}

/** The existing job id from a 409 `ingestion_in_progress` error, if that is what this is. */
export function inProgressJobId(error: unknown): string | null {
  if (error instanceof ApiError && error.code === 'ingestion_in_progress') {
    const jobId = (error.details as { jobId?: unknown } | undefined)?.jobId;
    return typeof jobId === 'string' ? jobId : null;
  }
  return null;
}
