import { LockKeyhole, Workflow } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, DEMO_LOGIN_EVENT, demoApi } from '../api/client';
import { useDocumentTitle } from '../lib/document-title';

type GateState = 'checking' | 'open' | 'login';

/**
 * The password screen of the public portfolio demo. When the API does not
 * run in demo mode (local development), it renders the app directly. The
 * password is checked by the server; nothing about it is in this bundle.
 */
export function DemoGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<GateState>('checking');
  // Remounts the app after signing in, so pages that failed with 401 reload.
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void demoApi.getSession().then((session) => {
      if (!cancelled) setState(session.mode === 'demo' && !session.authenticated ? 'login' : 'open');
    });
    const onLoginRequired = () => setState('login');
    window.addEventListener(DEMO_LOGIN_EVENT, onLoginRequired);
    return () => {
      cancelled = true;
      window.removeEventListener(DEMO_LOGIN_EVENT, onLoginRequired);
    };
  }, []);

  if (state === 'checking') return <div className="demo-gate" aria-busy="true" />;
  if (state === 'login') {
    return (
      <DemoLogin
        onSignedIn={() => {
          setGeneration((value) => value + 1);
          setState('open');
        }}
      />
    );
  }
  return <div key={generation} className="demo-gate-open">{children}</div>;
}

function DemoLogin({ onSignedIn }: { onSignedIn: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  useDocumentTitle('Sign in');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await demoApi.signIn(password);
      onSignedIn();
    } catch (failure) {
      setError(
        failure instanceof ApiError && (failure.status === 401 || failure.status === 429)
          ? failure.message
          : 'Could not reach CodeAtlas. Please try again.'
      );
      setSubmitting(false);
    }
  }

  return (
    <main className="demo-gate">
      <form className="demo-login panel" onSubmit={submit} aria-labelledby="demo-login-title">
        <div className="brand-mark" aria-hidden="true"><Workflow size={19} /></div>
        <h1 id="demo-login-title">CodeAtlas demo</h1>
        <p>
          A portfolio demo of CodeAtlas, a local-first workspace for understanding codebases. It is password-protected; enter the
          password you were given.
        </p>
        <label className="search-field">
          <LockKeyhole size={15} aria-hidden="true" />
          <input
            type="password"
            aria-label="Demo password"
            placeholder="Demo password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoFocus
          />
        </label>
        {error ? <p className="status-error" role="alert">{error}</p> : null}
        <button type="submit" className="primary-button" disabled={!password || submitting}>
          {submitting ? 'Checking…' : 'Enter the demo'}
        </button>
      </form>
    </main>
  );
}
