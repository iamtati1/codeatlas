import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { api, DEMO_LOGIN_EVENT } from '../api/client';
import { useDemoAccess } from '../lib/demo-access';
import { mockFetch } from '../test/fetch';
import { DemoGate } from './DemoGate';

function App() {
  const { readOnly } = useDemoAccess();
  const location = useLocation();
  return (
    <p>
      the app{readOnly ? ' (read-only)' : ''} at {location.pathname}
    </p>
  );
}

const renderGate = (path = '/') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <DemoGate>
        <App />
      </DemoGate>
    </MemoryRouter>
  );

const publicSession = (overrides: Record<string, unknown> = {}) => ({
  mode: 'public',
  authenticated: false,
  readOnly: true,
  ownerSignIn: false,
  publicAi: false,
  ...overrides,
});

describe('DemoGate', () => {
  it('opens the app directly when the API is not a password-protected demo (local development)', async () => {
    mockFetch(() => ({ status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } }));
    renderGate();
    expect(await screen.findByText(/^the app/)).toBeTruthy();
    expect(screen.queryByLabelText('Demo password')).toBeNull();
  });

  it('opens the app when a demo session already exists', async () => {
    mockFetch(() => ({ status: 200, body: { mode: 'demo', authenticated: true } }));
    renderGate();
    expect(await screen.findByText(/^the app/)).toBeTruthy();
  });

  it('asks for the password, explains a wrong one, and opens the app after a correct one', async () => {
    const sent: unknown[] = [];
    mockFetch(({ method, path, body }) => {
      if (method === 'POST' && path === '/api/v1/demo/session') {
        sent.push(body);
        return (body as { password: string }).password === 'right password!'
          ? { status: 200, body: { mode: 'demo', authenticated: true } }
          : { status: 401, body: { error: { code: 'invalid_demo_password', message: 'That password is not correct.' } } };
      }
      return { status: 200, body: { mode: 'demo', authenticated: false } };
    });
    renderGate();

    const input = await screen.findByLabelText('Demo password');
    expect(screen.queryByText(/^the app/)).toBeNull();
    expect((screen.getByRole('button', { name: 'Enter the demo' }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.type(input, 'wrong');
    await userEvent.click(screen.getByRole('button', { name: 'Enter the demo' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That password is not correct.');

    await userEvent.clear(input);
    await userEvent.type(input, 'right password!');
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText(/^the app/)).toBeTruthy();
    expect(sent).toEqual([{ password: 'wrong' }, { password: 'right password!' }]);
  });

  it('asks again when any request reports that the demo session is gone', async () => {
    mockFetch(({ path }) =>
      path === '/api/v1/demo/session'
        ? { status: 200, body: { mode: 'demo', authenticated: true } }
        : { status: 401, body: { error: { code: 'demo_login_required', message: 'Sign in to the CodeAtlas demo to continue.' } } }
    );
    renderGate();
    await screen.findByText(/^the app/);

    await expect(api.listRepositories()).rejects.toMatchObject({ status: 401, code: 'demo_login_required' });
    expect(await screen.findByLabelText('Demo password')).toBeTruthy();
  });

  it('listens for the event directly as well', async () => {
    mockFetch(() => ({ status: 200, body: { mode: 'demo', authenticated: true } }));
    renderGate();
    await screen.findByText(/^the app/);
    act(() => window.dispatchEvent(new Event(DEMO_LOGIN_EVENT)));
    expect(await screen.findByLabelText('Demo password')).toBeTruthy();
  });
});

describe('DemoGate — public read-only demo', () => {
  it('opens the workspace directly, with no password screen, and marks it read-only', async () => {
    mockFetch(() => ({ status: 200, body: publicSession() }));
    renderGate('/repositories/abc/dependencies');
    expect(await screen.findByText('the app (read-only) at /repositories/abc/dependencies')).toBeTruthy();
    expect(screen.queryByLabelText('Demo password')).toBeNull();
  });

  it('ignores /owner when there is no owner password', async () => {
    mockFetch(() => ({ status: 200, body: publicSession() }));
    renderGate('/owner');
    expect(await screen.findByText(/^the app \(read-only\)/)).toBeTruthy();
    expect(screen.queryByLabelText('Demo password')).toBeNull();
  });

  it('lets the owner sign in at /owner, then opens the workspace with write access', async () => {
    mockFetch(({ method }) =>
      method === 'POST'
        ? { status: 200, body: publicSession({ authenticated: true, readOnly: false, ownerSignIn: true }) }
        : { status: 200, body: publicSession({ ownerSignIn: true }) }
    );
    renderGate('/owner');
    expect(await screen.findByRole('heading', { name: 'Owner sign-in' })).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Demo password'), 'owner password, long enough');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('the app at /')).toBeTruthy();
  });

  it('opens a signed-in owner straight into the workspace with write access', async () => {
    mockFetch(() => ({ status: 200, body: publicSession({ authenticated: true, readOnly: false, ownerSignIn: true }) }));
    renderGate('/graph');
    expect(await screen.findByText('the app at /graph')).toBeTruthy();
  });
});
