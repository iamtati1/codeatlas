import { createSseParser } from '../lib/sse';
import type {
  AiStatus,
  AnswerEvent,
  ArchitectureOverview,
  ConversationDetail,
  ConversationSummary,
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
    if (response.status === 401 && body?.error?.code === DEMO_LOGIN_REQUIRED) {
      // The demo session expired (or was never started): ask for the password again.
      window.dispatchEvent(new Event(DEMO_LOGIN_EVENT));
    }
    throw new ApiError(
      response.status,
      body?.error?.code ?? 'http_error',
      body?.error?.message ?? `The request failed with status ${response.status}.`,
      body?.error?.details
    );
  }

  return body as T;
}

/** Error code the password-protected demo returns without a session. */
export const DEMO_LOGIN_REQUIRED = 'demo_login_required';
/** Window event fired when any request needs the demo password. */
export const DEMO_LOGIN_EVENT = 'codeatlas:demo-login-required';

/** Error code the public read-only demo returns for writes without the owner password. */
export const READ_ONLY_DEMO = 'read_only_demo';

export type DemoSession =
  | { mode: 'demo'; authenticated: boolean }
  | { mode: 'public'; authenticated: boolean; readOnly: boolean; ownerSignIn: boolean }
  | { mode: 'open' };

export const demoApi = {
  /**
   * `demo` (password-protected) or `public` (read-only) only when the API
   * runs a hosted demo; any other answer (no such route, the API
   * unreachable) leaves the app open, as in local development, and pages
   * report their own errors.
   */
  async getSession(): Promise<DemoSession> {
    try {
      const response = await fetch(`${API_URL}/api/v1/demo/session`, { headers: { Accept: 'application/json' } });
      if (!response.ok) return { mode: 'open' };
      const body = (await response.json()) as Partial<{ mode: string; authenticated: boolean; readOnly: boolean; ownerSignIn: boolean }>;
      if (body.mode === 'demo') return { mode: 'demo', authenticated: body.authenticated === true };
      if (body.mode === 'public') {
        return { mode: 'public', authenticated: body.authenticated === true, readOnly: body.readOnly !== false, ownerSignIn: body.ownerSignIn === true };
      }
      return { mode: 'open' };
    } catch {
      return { mode: 'open' };
    }
  },
  signIn: (password: string) =>
    request<{ mode: string; authenticated: boolean }>('/api/v1/demo/session', { method: 'POST', body: JSON.stringify({ password }) }),
};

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

  getAiStatus: () => request<AiStatus>('/api/v1/ai/status'),

  listConversations: (repositoryId: string) =>
    request<{ conversations: ConversationSummary[] }>(repositoryPath(repositoryId, '/conversations', {})),

  createConversation: (repositoryId: string, title?: string) =>
    request<{ conversation: ConversationSummary }>(repositoryPath(repositoryId, '/conversations', {}), {
      method: 'POST',
      body: JSON.stringify(title ? { title } : {}),
    }),

  getConversation: (repositoryId: string, conversationId: string) =>
    request<ConversationDetail>(repositoryPath(repositoryId, `/conversations/${encodeURIComponent(conversationId)}`, {})),

  askQuestion: (repositoryId: string, conversationId: string, content: string, options: { signal?: AbortSignal; onEvent: (event: AnswerEvent) => void }) =>
    streamAnswer(repositoryPath(repositoryId, `/conversations/${encodeURIComponent(conversationId)}/messages`, {}), content, options),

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

/**
 * Posts a question and reads the answer as server-sent events. Errors before
 * streaming (AI disabled, not analyzed, answer in progress) reject with an
 * ApiError; errors during streaming arrive as `error` events.
 */
async function streamAnswer(
  path: string,
  content: string,
  { signal, onEvent }: { signal?: AbortSignal; onEvent: (event: AnswerEvent) => void }
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      method: 'POST',
      headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
      signal,
    });
  } catch (error) {
    if ((error as { name?: string }).name === 'AbortError') throw error;
    throw new ApiError(0, 'network_error', 'Could not reach the CodeAtlas API.');
  }

  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string; details?: unknown } } | null;
    throw new ApiError(
      response.status,
      body?.error?.code ?? 'http_error',
      body?.error?.message ?? `The request failed with status ${response.status}.`,
      body?.error?.details
    );
  }

  const parser = createSseParser((event, data) => {
    try {
      onEvent({ event, data: JSON.parse(data) } as AnswerEvent);
    } catch {
      // Ignore malformed events rather than failing the whole answer.
    }
  });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parser.push(value);
  }
  parser.flush();
}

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
