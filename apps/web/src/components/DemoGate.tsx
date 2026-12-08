import { LockKeyhole, Workflow } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError, DEMO_LOGIN_EVENT, demoApi, type DemoSession } from '../api/client';
import { DemoAccessContext } from '../lib/demo-access';
import { useDocumentTitle } from '../lib/document-title';

/** The unlinked page where the owner of a public demo signs in to ingest. */
export const OWNER_SIGN_IN_PATH = '/owner';

/**
 * Access for the hosted demos. The password and its checks live on the
 * server; nothing about them is in this bundle.
 *
 * - Local development (no demo on the API): the app, unchanged.
 * - Public read-only demo: the app straight away, marked read-only; the
 *   owner can sign in at /owner to unlock ingestion.
 * - Password-protected demo: the password screen first.
 */
export function DemoGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<DemoSession | null>(null);
  const [loginRequired, setLoginRequired] = useState(false);
  // Remounts the app after signing in, so pages reload with the new access.
  const [generation, setGeneration] = useState(0);
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    void demoApi.getSession().then((result) => {
      if (!cancelled) setSession(result);
    });
    const onLoginRequired = () => setLoginRequired(true);
    window.addEventListener(DEMO_LOGIN_EVENT, onLoginRequired);
    return () => {
      cancelled = true;
      window.removeEventListener(DEMO_LOGIN_EVENT, onLoginRequired);
    };
  }, []);

  if (!session) return <div className="demo-gate" aria-busy="true" />;

  const signedIn = (owner: boolean) => {
    setLoginRequired(false);
    setSession((current) =>
      current?.mode === 'public' ? { ...current, authenticated: true, readOnly: false } : current?.mode === 'demo' ? { ...current, authenticated: true } : current
    );
    setGeneration((value) => value + 1);
    if (owner) navigate('/', { replace: true });
  };

  if (session.mode === 'demo' && (!session.authenticated || loginRequired)) {
    return <DemoLogin variant="demo" onSignedIn={() => signedIn(false)} />;
  }
  if (session.mode === 'public' && session.ownerSignIn && !session.authenticated && location.pathname === OWNER_SIGN_IN_PATH) {
    return <DemoLogin variant="owner" onSignedIn={() => signedIn(true)} />;
  }

  const readOnly = session.mode === 'public' && session.readOnly;
  return (
    <DemoAccessContext.Provider value={{ readOnly }}>
      <div key={generation} className="demo-gate-open">{children}</div>
    </DemoAccessContext.Provider>
  );
}

function DemoLogin({ variant, onSignedIn }: { variant: 'demo' | 'owner'; onSignedIn: () => void }) {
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
        <h1 id="demo-login-title">{variant === 'owner' ? 'Owner sign-in' : 'CodeAtlas demo'}</h1>
        {variant === 'owner' ? (
          <p>
            For the owner of this demo: signing in enables re-ingesting the demo repository. Visitors don't need this page; the
            demo is open to browse.
          </p>
        ) : (
          <p>
            A portfolio demo of CodeAtlas, a local-first workspace for understanding codebases. It is password-protected; enter the
            password you were given.
          </p>
        )}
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
          {submitting ? 'Checking…' : variant === 'owner' ? 'Sign in' : 'Enter the demo'}
        </button>
      </form>
    </main>
  );
}
