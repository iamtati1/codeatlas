import { useEffect, useState, type ReactNode } from 'react';
import {
  Activity, AlertTriangle, ArrowUpRight, Bot,
  Code2, GitFork, Github, Loader2, Network, ShieldCheck, Sparkles,
} from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../api/client';
import type { AiStatus, Repository } from '../api/types';
import { errorMessage } from '../components/states';
import { useDocumentTitle } from '../lib/document-title';

type Load = { state: 'loading' } | { state: 'error'; error: unknown } | { state: 'ready'; repositories: Repository[] };

export interface WorkspaceCounts {
  repositories: number;
  analyzed: number;
  inProgress: number;
  failed: number;
}

/** Counts from the repository list: analyzed = has a successful run; failed = latest run failed and nothing queued. */
export function workspaceCounts(repositories: readonly Repository[]): WorkspaceCounts {
  return {
    repositories: repositories.length,
    analyzed: repositories.filter((repository) => repository.latestSucceededRun !== null).length,
    inProgress: repositories.filter((repository) => repository.activeJob !== null).length,
    failed: repositories.filter((repository) => repository.activeJob === null && repository.latestRun?.status === 'failed').length,
  };
}

export function greeting(hour: number): string {
  if (hour < 5) return 'Good evening.';
  if (hour < 12) return 'Good morning.';
  if (hour < 18) return 'Good afternoon.';
  return 'Good evening.';
}

/** How the dashboard describes the assistant, from the API's real AI status (null while unknown). */
export function assistantStep(status: AiStatus | null): { text: string; state: string; muted: boolean } {
  const what = 'Each repository has an Assistant tab that answers from its own code and cites the exact files and lines.';
  if (!status) return { text: what, state: '…', muted: true };
  if (status.enabled) return { text: what, state: 'AVAILABLE', muted: false };
  if (status.reason === 'public_demo') {
    return { text: `${what} AI answers are turned off in this public demo.`, state: 'OFF IN DEMO', muted: true };
  }
  return { text: `${what} It needs an AI provider, and none is configured, so AI answers are off.`, state: 'AI OFF', muted: true };
}

/** The home dashboard: a summary of the user's repositories and where to go next. */
export function DashboardPage() {
  useDocumentTitle('Overview');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listRepositories()
      .then(({ repositories }) => !cancelled && setLoad({ state: 'ready', repositories }))
      .catch((error: unknown) => !cancelled && setLoad({ state: 'error', error }));
    api
      .getAiStatus()
      .then((status) => !cancelled && setAiStatus(status))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  const assistant = assistantStep(aiStatus);

  const counts = load.state === 'ready' ? workspaceCounts(load.repositories) : null;
  const value = (count: number | undefined) => (counts ? String(count) : '—');
  const hasRepositories = (counts?.repositories ?? 0) > 0;

  return (
    <section className="page">
      <div className="welcome-row">
        <div>
          <div className="eyebrow"><Sparkles size={14} aria-hidden="true" /> YOUR CODEBASE, UNDERSTOOD</div>
          <h1>{greeting(new Date().getHours())}</h1>
          <p className="subtitle">Get a clearer picture of how your software fits together.</p>
        </div>
        <Link to="/repositories" className="primary-button" style={{ textDecoration: 'none' }}><Github size={17} aria-hidden="true" /> Add a repository</Link>
      </div>

      {load.state === 'error' ? (
        <div className="notice" role="alert">
          <div className="notice-icon"><AlertTriangle size={17} aria-hidden="true" /></div>
          <div><strong>Could not load your repositories.</strong><p>{errorMessage(load.error)}</p></div>
        </div>
      ) : load.state === 'ready' && !hasRepositories ? (
        <div className="notice">
          <div className="notice-icon"><Activity size={17} aria-hidden="true" /></div>
          <div><strong>No repositories yet.</strong><p>Add a public GitHub repository under <Link to="/repositories" className="inline-link">Repositories</Link> to ingest and analyze it. Each repository then has Architecture, Code, Symbols and Dependencies views of its latest analysis. JavaScript and TypeScript are the analyzed languages.</p></div>
        </div>
      ) : null}

      <div className="section-heading"><div><h2>Workspace overview</h2><p>Your repositories at a glance. Open one for its files, symbols and dependencies.</p></div></div>

      <div className="stats-grid" aria-busy={load.state === 'loading'}>
        <Stat icon={load.state === 'loading' ? <Loader2 size={17} className="spin" aria-hidden="true" /> : <Github size={17} aria-hidden="true" />} label="Repositories" value={value(counts?.repositories)} note={<Link to="/repositories" className="inline-link">View all</Link>} />
        <Stat icon={<Code2 size={17} aria-hidden="true" />} label="Analyzed" value={value(counts?.analyzed)} note="With a successful analysis" />
        <Stat icon={<Activity size={17} aria-hidden="true" />} label="Ingesting" value={value(counts?.inProgress)} note="Queued or running now" />
        <Stat icon={<ShieldCheck size={17} aria-hidden="true" />} label="Needs attention" value={value(counts?.failed)} note="Latest ingestion failed" />
      </div>

      <div className="content-grid">
        <section className="panel getting-started" aria-labelledby="getting-started-heading">
          <div className="panel-heading"><div><h3 id="getting-started-heading">Get started with CodeAtlas</h3><p>Your path to understanding a codebase.</p></div><span className="step-count">3 STEPS</span></div>
          <div className="step"><div className="step-icon"><Github size={17} aria-hidden="true" /></div><div><strong>Add a GitHub repository</strong><p>Enter a public repository's owner/name or GitHub URL under Repositories.</p></div><span className="step-state">{hasRepositories ? 'DONE' : 'AVAILABLE'}</span></div>
          <div className="step"><div className="step-icon"><Network size={17} aria-hidden="true" /></div><div><strong><Link to="/graph" className="step-link">Explore the dependency graph</Link></strong><p>See which files import which, search for any file, and follow its imports. Browse code and symbols too.</p></div><span className="step-state">AVAILABLE</span></div>
          <div className="step"><div className="step-icon"><Bot size={17} aria-hidden="true" /></div><div><strong>Ask questions about your code</strong><p>{assistant.text}</p></div><span className={`step-state${assistant.muted ? ' muted' : ''}`}>{assistant.state}</span></div>
        </section>
        <section className="panel architecture" aria-labelledby="intelligence-heading">
          <div className="panel-heading"><div><h3 id="intelligence-heading">CodeAtlas intelligence</h3><p>How CodeAtlas works today.</p></div><span className="live-dot" aria-hidden="true" /></div>
          <div className="architecture-flow">
            <div className="flow-node"><Github size={17} aria-hidden="true" /><div><strong>Repository</strong><span>Public GitHub source</span></div></div>
            <div className="flow-connector" />
            <div className="flow-node"><GitFork size={17} aria-hidden="true" /><div><strong>Code analysis</strong><span>Files, symbols & imports</span></div></div>
            <div className="flow-connector" />
            <div className="flow-node accent-node"><Sparkles size={17} aria-hidden="true" /><div><strong>Code intelligence</strong><span>Search, graph & architecture · AI off by default</span></div><ArrowUpRight size={15} aria-hidden="true" /></div>
          </div>
          <div className="architecture-footer"><span>LOCAL-FIRST</span><span>v0.1</span></div>
        </section>
      </div>
      <footer className="footer"><span>CodeAtlas <span className="footer-dot">·</span> Built to make code make sense.</span><span>Code intelligence preview <span className="footer-dot">·</span> v0.1.0</span></footer>
    </section>
  );
}

export function Stat({ icon, label, value, note, compact = false }: { icon: ReactNode; label: string; value: string; note: ReactNode; compact?: boolean }) {
  return <div className="stat-card"><div className="stat-top"><span className="stat-icon">{icon}</span><span className="stat-label">{label}</span></div><div className={`stat-value ${compact ? 'compact' : ''}`}>{value}</div><div className="stat-note">{note}</div></div>;
}
