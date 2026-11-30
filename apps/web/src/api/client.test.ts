import { describe, expect, it } from 'vitest';
import { mockFetch } from '../test/fetch';
import { api, ApiError, inProgressJobId } from './client';

describe('api client', () => {
  it('sends JSON and returns the parsed body', async () => {
    const fetchMock = mockFetch(() => ({ status: 202, body: { job: { id: 'job-1' } } }));

    await expect(api.queueIngestion({ owner: 'o', repo: 'r' })).resolves.toEqual({ job: { id: 'job-1' } });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('http://localhost:4000/api/v1/repositories/ingestions');
    expect(init).toMatchObject({ method: 'POST', body: '{"owner":"o","repo":"r"}' });
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('turns the API error shape into an ApiError', async () => {
    mockFetch(() => ({
      status: 409,
      body: { error: { code: 'ingestion_in_progress', message: 'Already queued.', details: { jobId: 'job-9' } } },
    }));

    const error = await api.queueIngestion({ owner: 'o', repo: 'r' }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'ingestion_in_progress', message: 'Already queued.' });
    expect(inProgressJobId(error)).toBe('job-9');
  });

  it('reports non-JSON failures and network errors', async () => {
    mockFetch(() => ({ status: 502 }));
    await expect(api.listRepositories()).rejects.toMatchObject({ status: 502, code: 'http_error' });

    mockFetch(() => new TypeError('Failed to fetch'));
    await expect(api.listRepositories()).rejects.toMatchObject({ status: 0, code: 'network_error' });
  });

  it('only reads a job id from in-progress errors', () => {
    expect(inProgressJobId(new ApiError(400, 'invalid_request', 'bad', { jobId: 'x' }))).toBeNull();
    expect(inProgressJobId(new Error('boom'))).toBeNull();
  });
});
