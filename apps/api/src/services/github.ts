import { Octokit } from 'octokit';

/**
 * GitHub access for public-repository ingestion.
 *
 * - Optionally authenticated with a server-side token (GITHUB_TOKEN). The
 *   token lives only in this Octokit instance: it is never stored, logged,
 *   returned to clients, or included in error messages.
 * - Octokit's own throttling and retry plugins are disabled. The bundled
 *   throttler retries once after GitHub's full `retry-after`, which for the
 *   hourly limit can stall the single ingestion worker for up to an hour.
 *   Instead, requests retry a bounded number of times, wait at most
 *   `maxRetryWaitMs` per retry, and fail with a clear message when GitHub
 *   asks for a longer wait.
 * - Every request has a timeout and honors an optional AbortSignal.
 *
 * Callers never hold a database connection while these functions run
 * (see repository-ingestion.ts), so retry waits cannot pin pool clients.
 */

export interface GitHubRepositoryMetadata {
    githubRepositoryId: number;
    owner: string;
    name: string;
    fullName: string;
    description: string | null;
    defaultBranch: string;
    visibility: string | undefined;
    htmlUrl: string;
}

export interface GitHubFileEntry {
    path: string;
    sha: string;
    size: number | null;
}

export interface GitHubCallOptions {
    /** Aborts the request and any retry wait. */
    signal?: AbortSignal;
}

/** The subset of Octokit used here; tests substitute a fake. */
export interface OctokitLike {
    rest: {
        repos: {
            get(params: object): Promise<{ data: any }>;
            getBranch(params: object): Promise<{ data: any }>;
        };
        git: {
            getTree(params: object): Promise<{ data: any }>;
            getBlob(params: object): Promise<{ data: any }>;
        };
    };
}

export interface GitHubClientOptions {
    token?: string | null;
    /** Per-request timeout. */
    requestTimeoutMs?: number;
    /** Retries after the first attempt. */
    maxRetries?: number;
    /** Longest single wait; GitHub asking for longer fails immediately. */
    maxRetryWaitMs?: number;
    octokit?: OctokitLike;
    /** Transport for the built-in Octokit (tests substitute a fake). */
    fetch?: typeof fetch;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    now?: () => number;
}

export const GITHUB_DEFAULTS = {
    requestTimeoutMs: 30_000,
    maxRetries: 3,
    maxRetryWaitMs: 30_000,
} as const;

export class GitHubError extends Error {
    constructor(
        message: string,
        readonly status: number | null,
        readonly kind: 'rate_limited' | 'not_found' | 'unauthorized' | 'forbidden' | 'timeout' | 'cancelled' | 'failed'
    ) {
        super(message);
        this.name = 'GitHubError';
    }
}

function abortError(signal: AbortSignal): GitHubError {
    return new GitHubError('The GitHub request was cancelled.', null, 'cancelled');
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortError(signal));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortError(signal!));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

interface ErrorShape {
    status?: number;
    name?: string;
    response?: { headers?: Record<string, string | number | undefined> };
}

type Decision =
    | { retry: true; waitMs: number; reason: 'rate_limited' | 'transient' | 'timeout' }
    | { retry: false; error: GitHubError };

function header(error: ErrorShape, name: string): string | undefined {
    const value = error.response?.headers?.[name];
    return value === undefined ? undefined : String(value);
}

function formatWait(ms: number): string {
    const seconds = Math.ceil(ms / 1000);
    return seconds < 120 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`;
}

/** Classifies a failed request. Messages never include headers, URLs with credentials, or tokens. */
function classify(error: unknown, label: string, attempt: number, now: number, authenticated: boolean): Decision {
    const shape = (error ?? {}) as ErrorShape;
    const status = typeof shape.status === 'number' ? shape.status : null;

    if (status === 403 || status === 429) {
        const retryAfter = Number(header(shape, 'retry-after'));
        const remaining = header(shape, 'x-ratelimit-remaining');
        const reset = Number(header(shape, 'x-ratelimit-reset'));

        if (Number.isFinite(retryAfter) && retryAfter >= 0) {
            return { retry: true, waitMs: retryAfter * 1000, reason: 'rate_limited' };
        }
        if (remaining === '0' && Number.isFinite(reset)) {
            return { retry: true, waitMs: Math.max(0, reset * 1000 - now) + 1000, reason: 'rate_limited' };
        }
        if (status === 429) {
            return { retry: true, waitMs: backoff(attempt), reason: 'rate_limited' };
        }
        return { retry: false, error: new GitHubError(`GitHub refused the ${label} request (403).`, 403, 'forbidden') };
    }
    if (status === 401) {
        return {
            retry: false,
            error: new GitHubError(
                authenticated
                    ? 'GitHub rejected GITHUB_TOKEN (401). Check or remove the token.'
                    : `GitHub rejected the ${label} request (401).`,
                401,
                'unauthorized'
            ),
        };
    }
    if (status === 404) {
        return {
            retry: false,
            error: new GitHubError(
                `GitHub ${label} not found (404). The repository may not exist or may be private; only public repositories are supported.`,
                404,
                'not_found'
            ),
        };
    }
    if (status !== null && status >= 500) {
        return { retry: true, waitMs: backoff(attempt), reason: 'transient' };
    }
    if (status === null && (shape.name === 'TimeoutError' || shape.name === 'AbortError')) {
        return { retry: true, waitMs: backoff(attempt), reason: 'timeout' };
    }
    if (status === null) {
        // Network failure (connection reset, DNS); retry with backoff.
        return { retry: true, waitMs: backoff(attempt), reason: 'transient' };
    }
    return { retry: false, error: new GitHubError(`GitHub ${label} request failed (${status}).`, status, 'failed') };
}

function backoff(attempt: number): number {
    return Math.min(1000 * 2 ** attempt, 8000);
}

export interface GitHubClient {
    getPublicRepository(owner: string, repo: string, options?: GitHubCallOptions): Promise<GitHubRepositoryMetadata>;
    getRepositoryFileTree(
        owner: string,
        repo: string,
        options?: GitHubCallOptions
    ): Promise<{ files: GitHubFileEntry[]; truncated: boolean; commitSha: string }>;
    getGitHubBlobContent(owner: string, repo: string, sha: string, options?: GitHubCallOptions): Promise<Buffer>;
}

export function createGitHubClient(options: GitHubClientOptions = {}): GitHubClient {
    const token = options.token ?? null;
    const requestTimeoutMs = options.requestTimeoutMs ?? GITHUB_DEFAULTS.requestTimeoutMs;
    const maxRetries = options.maxRetries ?? GITHUB_DEFAULTS.maxRetries;
    const maxRetryWaitMs = options.maxRetryWaitMs ?? GITHUB_DEFAULTS.maxRetryWaitMs;
    const sleep = options.sleep ?? defaultSleep;
    const now = options.now ?? Date.now;
    const octokit: OctokitLike =
        options.octokit ??
        (new Octokit({
            ...(token ? { auth: token } : {}),
            ...(options.fetch ? { request: { fetch: options.fetch } } : {}),
            throttle: { enabled: false },
            retry: { enabled: false },
        }) as unknown as OctokitLike);

    async function call<T>(label: string, outer: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
        for (let attempt = 0; ; attempt++) {
            if (outer?.aborted) throw abortError(outer);
            const timeout = AbortSignal.timeout(requestTimeoutMs);
            const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;

            try {
                return await run(signal);
            } catch (error) {
                if (outer?.aborted) throw abortError(outer);
                // Octokit reports an aborted fetch as a 500 RequestError, so
                // the request's own timeout signal is the reliable check.
                const decision: Decision = timeout.aborted
                    ? { retry: true, waitMs: backoff(attempt), reason: 'timeout' }
                    : classify(error, label, attempt, now(), token !== null);
                if (!decision.retry) throw decision.error;

                if (decision.reason === 'rate_limited' && decision.waitMs > maxRetryWaitMs) {
                    throw new GitHubError(
                        `GitHub rate limit reached; GitHub asks to wait ${formatWait(decision.waitMs)}. ` +
                            (token ? 'Try again later.' : 'Set GITHUB_TOKEN for a higher limit, or try again later.'),
                        (error as ErrorShape).status ?? null,
                        'rate_limited'
                    );
                }
                if (attempt >= maxRetries) {
                    throw decision.reason === 'rate_limited'
                        ? new GitHubError(
                              `GitHub rate limit still reached after ${maxRetries} retries.` +
                                  (token ? '' : ' Set GITHUB_TOKEN for a higher limit.'),
                              (error as ErrorShape).status ?? null,
                              'rate_limited'
                          )
                        : decision.reason === 'timeout'
                          ? new GitHubError(`GitHub ${label} request timed out after ${maxRetries + 1} attempts.`, null, 'timeout')
                          : new GitHubError(`GitHub ${label} request failed after ${maxRetries + 1} attempts.`, null, 'failed');
                }
                await sleep(Math.min(decision.waitMs, maxRetryWaitMs), outer);
            }
        }
    }

    return {
        async getPublicRepository(owner, repo, callOptions = {}) {
            const { data } = await call('repository', callOptions.signal, (signal) =>
                octokit.rest.repos.get({ owner, repo, request: { signal } })
            );
            return {
                githubRepositoryId: data.id,
                owner: data.owner.login,
                name: data.name,
                fullName: data.full_name,
                description: data.description,
                defaultBranch: data.default_branch,
                visibility: data.visibility,
                htmlUrl: data.html_url,
            };
        },

        async getRepositoryFileTree(owner, repo, callOptions = {}) {
            const repository = await call('repository', callOptions.signal, (signal) =>
                octokit.rest.repos.get({ owner, repo, request: { signal } })
            );
            const branch = await call('branch', callOptions.signal, (signal) =>
                octokit.rest.repos.getBranch({ owner, repo, branch: repository.data.default_branch, request: { signal } })
            );
            const tree = await call('tree', callOptions.signal, (signal) =>
                octokit.rest.git.getTree({ owner, repo, tree_sha: branch.data.commit.sha, recursive: '1', request: { signal } })
            );

            const files = ((tree.data.tree ?? []) as { type?: string; path?: string; sha?: string; size?: number }[])
                .filter((entry) => entry.type === 'blob' && entry.path && entry.sha)
                .map((entry) => ({ path: entry.path!, sha: entry.sha!, size: entry.size ?? null }));

            return { files, truncated: Boolean(tree.data.truncated), commitSha: branch.data.commit.sha };
        },

        async getGitHubBlobContent(owner, repo, sha, callOptions = {}) {
            const { data } = await call('blob', callOptions.signal, (signal) =>
                octokit.rest.git.getBlob({ owner, repo, file_sha: sha, request: { signal } })
            );

            if (data.encoding !== 'base64') {
                throw new Error(`Unsupported GitHub blob encoding: ${data.encoding}`);
            }
            const content = Buffer.from(data.content, 'base64');
            if (content.length !== data.size) {
                throw new Error(`GitHub blob size mismatch. Expected ${data.size} bytes, received ${content.length} bytes.`);
            }
            return content;
        },
    };
}

// ---- process-wide client -------------------------------------------------------

let client: GitHubClient = createGitHubClient();

/** Called once at startup with the validated server configuration. */
export function configureGitHub(options: GitHubClientOptions): void {
    client = createGitHubClient(options);
}

export function getPublicRepository(owner: string, repo: string, options?: GitHubCallOptions) {
    return client.getPublicRepository(owner, repo, options);
}

export function getRepositoryFileTree(owner: string, repo: string, options?: GitHubCallOptions) {
    return client.getRepositoryFileTree(owner, repo, options);
}

export function getGitHubBlobContent(owner: string, repo: string, sha: string, options?: GitHubCallOptions) {
    return client.getGitHubBlobContent(owner, repo, sha, options);
}
