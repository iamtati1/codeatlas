import { vi } from 'vitest';

export interface MockRequest {
  method: string;
  path: string;
  body: unknown;
}

export type MockResponse = { status: number; body?: unknown } | Error;

/**
 * Replaces global fetch. `handler` receives each request (path without the
 * API origin) and returns a status and JSON body, or an Error to simulate a
 * network failure. Restored automatically after each test.
 */
export function mockFetch(handler: (request: MockRequest) => MockResponse | Promise<MockResponse>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const result = await handler({
      method: init?.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });

    if (result instanceof Error) {
      throw result;
    }

    return new Response(result.body === undefined ? null : JSON.stringify(result.body), {
      status: result.status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

export function makeJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    status: 'queued',
    phase: null,
    progress: {},
    owner: 'octocat',
    repo: 'hello-world',
    repositoryId: null,
    analysisRunId: null,
    errorSummary: null,
    createdAt: '2026-11-30T12:00:00.000Z',
    startedAt: null,
    completedAt: null,
    updatedAt: '2026-11-30T12:00:00.000Z',
    ...overrides,
  };
}

export function makeRepository(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    fullName: 'octocat/hello-world',
    description: 'A test repository',
    defaultBranch: 'main',
    visibility: 'public',
    htmlUrl: 'https://github.com/octocat/hello-world',
    indexingStatus: 'ready',
    lastIndexedAt: '2026-11-30T12:00:00.000Z',
    latestRun: null,
    latestSucceededRun: null,
    activeJob: null,
    ...overrides,
  };
}
