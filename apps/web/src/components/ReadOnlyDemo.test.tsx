import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { DemoAccessContext } from '../lib/demo-access';
import { assistantStep } from '../pages/DashboardPage';
import { RepositoryAssistantPage } from '../pages/RepositoryAssistantPage';
import { RepositoryPage } from '../pages/RepositoryPage';
import { makeRepository, mockFetch } from '../test/fetch';
import { AppShell } from './AppShell';
import { IngestRepositoryForm } from './IngestRepositoryForm';

const ID = '11111111-1111-4111-8111-111111111111';
const RUN = { id: 'r', status: 'succeeded', commitSha: 'abcdef1', analyzerVersion: 'v', startedAt: null, completedAt: '2026-12-08T12:00:00.000Z', errorSummary: null };

const withAccess = (readOnly: boolean, children: ReactNode, path = '/') => (
  <DemoAccessContext.Provider value={{ readOnly }}>
    <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
  </DemoAccessContext.Provider>
);

describe('read-only public demo in the UI', () => {
  it('replaces the ingest form with an explanation', () => {
    render(withAccess(true, <IngestRepositoryForm onQueued={() => undefined} />));
    expect(screen.getByText('This is a read-only public demo')).toBeTruthy();
    expect(screen.getByText(/run CodeAtlas locally/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Ingest/ })).toBeNull();
  });

  it('keeps the ingest form everywhere else (local development, owner)', () => {
    render(withAccess(false, <IngestRepositoryForm onQueued={() => undefined} />));
    expect(screen.getByRole('button', { name: /Ingest/ })).toBeTruthy();
    expect(screen.queryByText('This is a read-only public demo')).toBeNull();
  });

  it('hides Re-ingest on a repository in the read-only demo', async () => {
    mockFetch(() => ({ status: 200, body: makeRepository({ id: ID, latestRun: RUN, latestSucceededRun: RUN }) }));
    const page = (readOnly: boolean) =>
      withAccess(
        readOnly,
        <Routes>
          <Route path="/repositories/:repositoryId" element={<RepositoryPage />} />
        </Routes>,
        `/repositories/${ID}`
      );

    const view = render(page(true));
    expect(await screen.findByRole('heading', { name: 'octocat/hello-world' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Re-ingest/ })).toBeNull();
    view.unmount();

    render(page(false));
    expect(await screen.findByRole('button', { name: /Re-ingest/ })).toBeTruthy();
  });

  it('marks the workspace as a read-only demo in the top bar', async () => {
    mockFetch(() => ({ status: 200, body: { status: 'ok' } }));
    const shell = (readOnly: boolean) =>
      withAccess(
        readOnly,
        <Routes>
          <Route element={<AppShell healthIntervalMs={60_000} />}>
            <Route index element={<p>page</p>} />
          </Route>
        </Routes>
      );

    const view = render(shell(true));
    await screen.findByText('API connected');
    expect(screen.getByText('Read-only demo')).toBeTruthy();
    view.unmount();

    render(shell(false));
    await screen.findByText('API connected');
    expect(screen.queryByText('Read-only demo')).toBeNull();
  });

  it('shows visitors what the assistant does, without requesting any conversation or AI status', async () => {
    const requested: string[] = [];
    mockFetch(({ path }) => {
      requested.push(path);
      return { status: 200, body: makeRepository({ id: ID, latestRun: RUN, latestSucceededRun: RUN }) };
    });
    render(
      withAccess(
        true,
        <Routes>
          <Route path="/repositories/:repositoryId/assistant" element={<RepositoryAssistantPage />} />
        </Routes>,
        `/repositories/${ID}/assistant?c=22222222-2222-4222-8222-222222222222`
      )
    );

    expect(await screen.findByRole('heading', { name: 'AI answers are turned off in this public demo' })).toBeTruthy();
    expect(screen.getByText(/CodeAtlas includes an AI assistant/)).toBeTruthy();
    expect(screen.getByText(/saved conversations are private to the owner/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('link', { name: 'dependency graph' }).getAttribute('href')).toBe(`/repositories/${ID}/dependencies`);
    expect(requested.some((path) => path.includes('/conversations') || path.includes('/ai/status'))).toBe(false);
  });

  it('describes the assistant on the dashboard from the real AI status', () => {
    expect(assistantStep({ enabled: true, provider: 'openai', reason: null })).toMatchObject({ state: 'AVAILABLE', muted: false });
    const demo = assistantStep({ enabled: false, provider: null, reason: 'public_demo', message: 'x' });
    expect(demo.state).toBe('OFF IN DEMO');
    expect(demo.text).toMatch(/answers from its own code.*turned off in this public demo/);
    const local = assistantStep({ enabled: false, provider: null, reason: 'not_configured' });
    expect(local).toMatchObject({ state: 'AI OFF' });
    expect(local.text).toMatch(/none is configured/);
    expect(local.text).not.toMatch(/this build includes none/);
  });
});
