import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationDetail } from '../api/types';
import { makeRepository } from '../test/fetch';
import { RepositoryAssistantPage } from './RepositoryAssistantPage';

const ID = '11111111-1111-4111-8111-111111111111';
const CONVERSATION = '22222222-2222-4222-8222-222222222222';
const BASE = `/repositories/${ID}`;
const SNAPSHOT = { runId: 'run-2', commitSha: 'bbbbbbb222', completedAt: null, analyzerVersion: 'v', treeTruncated: false };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function savedConversation(overrides: Partial<ConversationDetail> = {}): ConversationDetail {
  return {
    conversation: { id: CONVERSATION, title: 'How does auth work?' },
    latestSnapshot: { runId: 'run-2', commitSha: 'bbbbbbb222' },
    messages: [
      { id: 'm1', role: 'user', content: 'How does auth work?', status: 'complete', errorCode: null, analysisRunId: 'run-1', commitSha: 'aaaaaaa111', stale: false, createdAt: '', completedAt: '', citations: [] },
      {
        id: 'm2',
        role: 'assistant',
        content: 'Sessions are checked by SessionManager [[cite:1]] <script>alert(1)</script> and middleware [[cite:2]].',
        status: 'complete',
        errorCode: null,
        analysisRunId: 'run-1',
        commitSha: 'aaaaaaa111',
        stale: true,
        createdAt: '',
        completedAt: '',
        citations: [
          { ordinal: 1, path: 'src/auth/session.ts', kind: 'code', startLine: 10, endLine: 12, citedText: 'export class SessionManager {\n  a\n}', citedTextSha256: 'x', analysisRunId: 'run-1', verified: true, currentStatus: 'changed' },
          { ordinal: 2, path: 'src/auth/middleware.ts', kind: 'code', startLine: 3, endLine: 3, citedText: 'export function requireAuth() {}', citedTextSha256: 'y', analysisRunId: 'run-1', verified: true, currentStatus: 'unchanged' },
        ],
      },
    ],
    ...overrides,
  };
}

/** A streaming body the test writes to, one SSE event at a time. */
function controllableStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
  const encoder = new TextEncoder();
  return {
    response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    send: (event: string, data: unknown) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
    close: () => controller.close(),
  };
}

interface Routes {
  aiEnabled?: boolean;
  conversations?: unknown[];
  detail?: ConversationDetail;
  onMessage?: (init: RequestInit) => Response | Promise<Response>;
}

function mockApi(routes: Routes) {
  const calls: { method: string; path: string; signal?: AbortSignal | null }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname, signal: init.signal });
    if (url.pathname === '/api/v1/ai/status') {
      return json(200, routes.aiEnabled ? { enabled: true, provider: 'fake', reason: null } : { enabled: false, provider: null, reason: 'not_configured', message: 'AI features are disabled.' });
    }
    if (url.pathname === `/api/v1/repositories/${ID}`) return json(200, makeRepository({ id: ID }));
    if (url.pathname === `/api/v1/repositories/${ID}/conversations` && method === 'GET') return json(200, { conversations: routes.conversations ?? [] });
    if (url.pathname === `/api/v1/repositories/${ID}/conversations` && method === 'POST') {
      return json(201, { conversation: { id: CONVERSATION, title: 'New conversation', createdAt: '', updatedAt: '', messageCount: 0 } });
    }
    if (url.pathname.endsWith('/messages') && method === 'POST') return routes.onMessage ? routes.onMessage(init) : json(500, {});
    if (url.pathname === `/api/v1/repositories/${ID}/conversations/${CONVERSATION}`) return json(200, routes.detail ?? savedConversation());
    return json(404, { error: { code: 'not_found', message: url.pathname } });
  });
  return calls;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

const renderAt = (search = '') =>
  render(
    <MemoryRouter initialEntries={[`${BASE}/assistant${search}`]}>
      <Routes>
        <Route path="/repositories/:repositoryId/assistant" element={<><RepositoryAssistantPage /><LocationProbe /></>} />
        <Route path="/repositories/:repositoryId/code" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>
  );

afterEach(() => vi.restoreAllMocks());

describe('RepositoryAssistantPage', () => {
  it('explains that AI is off, keeps saved conversations readable, and disables asking', async () => {
    mockApi({ conversations: [{ id: CONVERSATION, title: 'How does auth work?', createdAt: '', updatedAt: '', messageCount: 2 }] });
    renderAt(`?c=${CONVERSATION}`);

    expect(await screen.findByText('AI answers are off.')).toBeTruthy();
    expect((screen.getByLabelText('Ask about this repository') as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Ask' }) as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText(/Sessions are checked by SessionManager/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'How does auth work?' }).getAttribute('aria-current')).toBe('page');
  });

  it('shows the snapshot, the stale state, citation statuses and the original cited text, rendering answer text as text', async () => {
    mockApi({});
    renderAt(`?c=${CONVERSATION}`);

    const answer = await screen.findByRole('article', { name: 'Answer' });
    expect(within(answer).getByText(/Answered from commit/).textContent).toContain('aaaaaaa');
    expect(within(answer).getByText(/re-analyzed since \(now bbbbbbb\)/)).toBeTruthy();
    expect(within(answer).getByText('changed since this answer')).toBeTruthy();
    expect(within(answer).getByText('unchanged in the latest analysis')).toBeTruthy();
    // Both citations come from an older snapshot, so both offer the original text.
    expect(within(answer).getAllByText('Text as cited (original snapshot)', { selector: 'summary' })).toHaveLength(2);
    expect(answer.querySelector('script')).toBeNull();
    expect(within(answer).getByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();

    const marker = within(answer).getByRole('link', { name: 'Citation 1: src/auth/session.ts, lines 10 to 12' });
    expect(marker.getAttribute('href')).toBe('#m2-citation-1');
  });

  it('opens a cited file at the cited line in the code explorer', async () => {
    mockApi({});
    renderAt(`?c=${CONVERSATION}`);
    await userEvent.click(await screen.findByRole('link', { name: /src\/auth\/session\.ts:10–12/ }));
    expect(screen.getByTestId('location').textContent).toBe(`${BASE}/code?file=src%2Fauth%2Fsession.ts&line=10`);
  });

  it('creates a conversation, streams the answer, then shows the saved answer with sources', async () => {
    const stream = controllableStream();
    const calls = mockApi({ aiEnabled: true, onMessage: () => stream.response });
    renderAt();

    const input = await screen.findByLabelText('Ask about this repository');
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    await userEvent.type(input, 'How does auth work?{Enter}');

    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`${BASE}/assistant?c=${CONVERSATION}`));
    await act(async () => {
      stream.send('start', { conversationId: CONVERSATION, userMessageId: 'm1', assistantMessageId: 'm2', snapshot: SNAPSHOT, evidenceCount: 3 });
      stream.send('delta', { text: 'Sessions are checked by SessionManager [[cite:1]]' });
    });
    const live = await screen.findByRole('article', { name: 'Answer in progress' });
    expect(within(live).getByText(/Answering from commit/).textContent).toContain('bbbbbbb');
    expect(within(live).getByText(/Sessions are checked by SessionManager/)).toBeTruthy();
    // Before validated citations arrive, the marker is not a link.
    expect(within(live).queryByRole('link')).toBeNull();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    await act(async () => {
      stream.send('citations', { citations: savedConversation().messages[1]!.citations });
      stream.send('done', { assistantMessageId: 'm2', status: 'complete', content: 'x', rejectedCitations: 0 });
      stream.close();
    });

    expect(await screen.findByRole('article', { name: 'Answer' })).toBeTruthy();
    expect(screen.queryByRole('article', { name: 'Answer in progress' })).toBeNull();
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.path)).toEqual([
      `/api/v1/repositories/${ID}/conversations`,
      `/api/v1/repositories/${ID}/conversations/${CONVERSATION}/messages`,
    ]);
    // The stream was not cancelled by navigating to the new conversation.
    expect(calls.find((call) => call.path.endsWith('/messages'))!.signal!.aborted).toBe(false);
  });

  it('stops a streaming answer', async () => {
    const stream = controllableStream();
    const calls = mockApi({ aiEnabled: true, detail: savedConversation({ messages: [] }), onMessage: () => stream.response });
    renderAt(`?c=${CONVERSATION}`);

    const input = await screen.findByLabelText('Ask about this repository');
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    await userEvent.type(input, 'How does auth work?');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await act(async () => stream.send('delta', { text: 'Partial' }));

    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(calls.find((call) => call.path.endsWith('/messages'))!.signal!.aborted).toBe(true));
  });

  it('shows streamed errors and refusals before streaming', async () => {
    const stream = controllableStream();
    mockApi({ aiEnabled: true, detail: savedConversation({ messages: [] }), onMessage: () => stream.response });
    renderAt(`?c=${CONVERSATION}`);
    const input = await screen.findByLabelText('Ask about this repository');
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    await userEvent.type(input, 'auth{Enter}');
    await act(async () => {
      stream.send('error', { code: 'timeout', message: 'The AI provider took too long to answer.' });
    });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('The AI provider took too long to answer.')).toBeTruthy();
  });

  it('reports an answer already in progress', async () => {
    mockApi({
      aiEnabled: true,
      detail: savedConversation({ messages: [] }),
      onMessage: () => json(409, { error: { code: 'answer_in_progress', message: 'An answer is already being generated in this conversation.' } }),
    });
    renderAt(`?c=${CONVERSATION}`);
    const input = await screen.findByLabelText('Ask about this repository');
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    await userEvent.type(input, 'auth{Enter}');
    expect(await screen.findByText('An answer is already being generated in this conversation.')).toBeTruthy();
  });

  it('shows insufficient evidence and failed answers clearly', async () => {
    mockApi({
      detail: savedConversation({
        messages: [
          { id: 'a1', role: 'assistant', content: "I couldn't find enough evidence in this snapshot to answer. No source code matched: weather.", status: 'insufficient_evidence', errorCode: null, analysisRunId: 'run-2', commitSha: 'bbbbbbb222', stale: false, createdAt: '', completedAt: '', citations: [] },
          { id: 'a2', role: 'assistant', content: 'Partial text', status: 'failed', errorCode: 'timeout', analysisRunId: 'run-2', commitSha: 'bbbbbbb222', stale: false, createdAt: '', completedAt: '', citations: [] },
        ],
      }),
    });
    renderAt(`?c=${CONVERSATION}`);
    expect(await screen.findByText(/couldn't find enough evidence/)).toBeTruthy();
    expect(screen.getByText(/The answer timed out\. The partial answer above is incomplete and has no sources\./)).toBeTruthy();
  });

  it('uses Enter to send and Shift+Enter for a new line', async () => {
    const calls = mockApi({ aiEnabled: true, detail: savedConversation({ messages: [] }), onMessage: () => json(503, { error: { code: 'ai_disabled', message: 'off' } }) });
    renderAt(`?c=${CONVERSATION}`);
    const input = (await screen.findByLabelText('Ask about this repository')) as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await userEvent.type(input, 'line one{Shift>}{Enter}{/Shift}line two');
    expect(input.value).toBe('line one\nline two');
    expect(calls.some((call) => call.path.endsWith('/messages'))).toBe(false);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(calls.some((call) => call.path.endsWith('/messages'))).toBe(true));
  });
});
