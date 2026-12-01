import { describe, expect, it, vi } from 'vitest';
import { createGitHubClient, defaultSleep, GitHubError } from './github.js';

const TOKEN = `ghp_${'x'.repeat(36)}`;
const NOW = 1_700_000_000_000;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const REPO = {
    id: 1,
    owner: { login: 'octocat' },
    name: 'hello',
    full_name: 'octocat/hello',
    description: null,
    default_branch: 'main',
    visibility: 'public',
    html_url: 'https://github.com/octocat/hello',
};

/** A fake GitHub: `responses` are consumed in order; every request is recorded. */
function fakeGitHub(responses: (Response | ((init: RequestInit) => Promise<Response>))[]) {
    const requests: { url: string; headers: Headers }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        requests.push({ url: String(input), headers: new Headers(init.headers) });
        const next = responses.shift();
        if (!next) throw new Error('No more fake responses');
        return typeof next === 'function' ? next(init) : next;
    });
    return { fetch: fetchImpl as unknown as typeof fetch, requests };
}

function client(fake: { fetch: typeof fetch }, overrides: Parameters<typeof createGitHubClient>[0] = {}) {
    const waits: number[] = [];
    const github = createGitHubClient({
        fetch: fake.fetch,
        now: () => NOW,
        sleep: async (ms) => {
            waits.push(ms);
        },
        ...overrides,
    });
    return { github, waits };
}

describe('GitHub client', () => {
    it('sends no Authorization header without a token', async () => {
        const fake = fakeGitHub([json(200, REPO)]);
        const { github } = client(fake);
        await expect(github.getPublicRepository('octocat', 'hello')).resolves.toMatchObject({ fullName: 'octocat/hello' });
        expect(fake.requests[0]!.headers.get('authorization')).toBeNull();
    });

    it('authenticates with a server-side token', async () => {
        const fake = fakeGitHub([json(200, REPO)]);
        const { github } = client(fake, { token: TOKEN });
        await github.getPublicRepository('octocat', 'hello');
        expect(fake.requests[0]!.headers.get('authorization')).toBe(`token ${TOKEN}`);
        expect(fake.requests[0]!.url).not.toContain(TOKEN);
    });

    it('waits for the retry-after GitHub gives on a secondary rate limit, then succeeds', async () => {
        const fake = fakeGitHub([json(403, { message: 'secondary rate limit' }, { 'retry-after': '7' }), json(200, REPO)]);
        const { github, waits } = client(fake);
        await expect(github.getPublicRepository('octocat', 'hello')).resolves.toMatchObject({ name: 'hello' });
        expect(waits).toEqual([7_000]);
    });

    it('waits until x-ratelimit-reset when it is within the cap', async () => {
        const reset = String(Math.floor((NOW + 20_000) / 1000));
        const fake = fakeGitHub([
            json(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }),
            json(200, REPO),
        ]);
        const { github, waits } = client(fake);
        await github.getPublicRepository('octocat', 'hello');
        expect(waits).toHaveLength(1);
        expect(waits[0]).toBeGreaterThanOrEqual(20_000);
        expect(waits[0]).toBeLessThanOrEqual(21_000);
    });

    it('fails immediately, without waiting, when GitHub asks for a longer wait than the cap', async () => {
        const reset = String(Math.floor((NOW + 45 * 60_000) / 1000));
        const fake = fakeGitHub([json(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset })]);
        const { github, waits } = client(fake);

        const error = await github.getPublicRepository('octocat', 'hello').catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(GitHubError);
        expect(error).toMatchObject({ kind: 'rate_limited', status: 403 });
        expect((error as Error).message).toMatch(/asks to wait 46 min\. Set GITHUB_TOKEN/);
        expect(waits).toEqual([]);
        expect(fake.requests).toHaveLength(1);
    });

    it('gives up with a clear error after the bounded number of retries', async () => {
        const limited = () => json(429, { message: 'slow down' }, { 'retry-after': '1' });
        const fake = fakeGitHub([limited(), limited(), limited()]);
        const { github, waits } = client(fake, { maxRetries: 2, token: TOKEN });

        const error = await github.getPublicRepository('octocat', 'hello').catch((caught: unknown) => caught);
        expect(error).toMatchObject({ kind: 'rate_limited' });
        expect((error as Error).message).toBe('GitHub rate limit still reached after 2 retries.');
        expect(waits).toEqual([1_000, 1_000]);
        expect(fake.requests).toHaveLength(3);
    });

    it('retries server errors with bounded exponential backoff', async () => {
        const fake = fakeGitHub([json(502, {}), json(503, {}), json(200, REPO)]);
        const { github, waits } = client(fake);
        await github.getPublicRepository('octocat', 'hello');
        expect(waits).toEqual([1_000, 2_000]);
    });

    it('times out a hung request and retries it, then reports the timeout', async () => {
        const hang = (init: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
            });
        const fake = fakeGitHub([hang, hang]);
        const { github, waits } = client(fake, { requestTimeoutMs: 20, maxRetries: 1 });

        const error = await github.getPublicRepository('octocat', 'hello').catch((caught: unknown) => caught);
        expect(error).toMatchObject({ kind: 'timeout' });
        expect(waits).toEqual([1_000]);
        expect(fake.requests).toHaveLength(2);
    });

    it('stops at once when the caller cancels, including during a retry wait', async () => {
        const controller = new AbortController();
        const fake = fakeGitHub([json(403, {}, { 'retry-after': '5' })]);
        const github = createGitHubClient({
            fetch: fake.fetch,
            now: () => NOW,
            sleep: (ms, signal) => {
                controller.abort();
                return defaultSleep(ms, signal);
            },
        });

        const error = await github.getPublicRepository('octocat', 'hello', { signal: controller.signal }).catch((caught: unknown) => caught);
        expect(error).toMatchObject({ kind: 'cancelled' });
        await expect(github.getPublicRepository('octocat', 'hello', { signal: controller.signal })).rejects.toMatchObject({ kind: 'cancelled' });
    });

    it('reports 401 and 404 without echoing the token', async () => {
        const fake = fakeGitHub([json(401, { message: 'Bad credentials' }), json(404, { message: 'Not Found' })]);
        const { github } = client(fake, { token: TOKEN });

        const unauthorized = (await github.getPublicRepository('octocat', 'hello').catch((caught: unknown) => caught)) as Error;
        expect(unauthorized.message).toBe('GitHub rejected GITHUB_TOKEN (401). Check or remove the token.');
        const missing = (await github.getPublicRepository('octocat', 'hello').catch((caught: unknown) => caught)) as Error;
        expect(missing.message).toMatch(/not found \(404\).*only public repositories are supported/);
        expect(JSON.stringify([unauthorized, missing, unauthorized.message, missing.message])).not.toContain(TOKEN);
    });

    it('downloads a tree and a blob through the same retry policy', async () => {
        const content = Buffer.from('export const a = 1;\n');
        const fake = fakeGitHub([
            json(200, REPO),
            json(200, { commit: { sha: 'c0ffee' } }),
            json(502, {}),
            json(200, { tree: [{ type: 'blob', path: 'a.ts', sha: 'b1', size: content.length }, { type: 'tree', path: 'src', sha: 't' }], truncated: false }),
            json(200, { encoding: 'base64', content: content.toString('base64'), size: content.length }),
        ]);
        const { github, waits } = client(fake);

        await expect(github.getRepositoryFileTree('octocat', 'hello')).resolves.toEqual({
            files: [{ path: 'a.ts', sha: 'b1', size: content.length }],
            truncated: false,
            commitSha: 'c0ffee',
        });
        expect(waits).toEqual([1_000]);
        await expect(github.getGitHubBlobContent('octocat', 'hello', 'b1')).resolves.toEqual(content);
    });
});

describe('defaultSleep', () => {
    it('resolves after the delay and rejects promptly when aborted', async () => {
        await expect(defaultSleep(5)).resolves.toBeUndefined();
        const controller = new AbortController();
        const pending = defaultSleep(60_000, controller.signal);
        controller.abort();
        await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    });
});
