import type { ReactNode } from 'react';
import {
  Activity, ArrowUpRight, Bot, Boxes, ChevronDown,
  Code2, GitBranch, GitFork, Github, ShieldCheck, Sparkles,
} from 'lucide-react';

/** The original foundation dashboard, unchanged apart from moving into its own page. */
export function DashboardPage() {
  return (
    <section className="page">
      <div className="welcome-row">
        <div>
          <div className="eyebrow"><Sparkles size={14} /> YOUR CODEBASE, UNDERSTOOD</div>
          <h1>Good morning.</h1>
          <p className="subtitle">Get a clearer picture of how your software fits together.</p>
        </div>
        <button className="primary-button" disabled><Github size={17} /> Connect repository <span className="button-soon">COMING SOON</span></button>
      </div>

      <div className="notice">
        <div className="notice-icon"><Activity size={17} /></div>
        <div><strong>You're looking at the CodeAtlas foundation preview.</strong><p>Repository connection and live analysis are next. The sample workspace below is illustrative, not real repository data.</p></div>
      </div>

      <div className="section-heading"><div><h2>Workspace overview</h2><p>Your repository intelligence at a glance.</p></div><button className="quiet-button" disabled>Last 7 days <ChevronDown size={14} /></button></div>

      <div className="stats-grid">
        <Stat icon={<Github size={17} />} label="Repositories" value="—" note="Connect your first repo" />
        <Stat icon={<Code2 size={17} />} label="Files analyzed" value="—" note="Awaiting ingestion" />
        <Stat icon={<GitBranch size={17} />} label="Dependencies" value="—" note="Awaiting analysis" />
        <Stat icon={<ShieldCheck size={17} />} label="Analysis status" value="Not started" note="Your data stays yours" compact />
      </div>

      <div className="content-grid">
        <section className="panel getting-started">
          <div className="panel-heading"><div><h3>Get started with CodeAtlas</h3><p>Your path to understanding a codebase.</p></div><span className="step-count">0 OF 3</span></div>
          <div className="step"><div className="step-icon"><Github size={17} /></div><div><strong>Connect a GitHub repository</strong><p>Choose a repository you own or have permission to access.</p></div><span className="step-state">NEXT</span></div>
          <div className="step"><div className="step-icon"><Boxes size={17} /></div><div><strong>Analyze its structure</strong><p>Map files, symbols, imports, and dependencies.</p></div><span className="step-state muted">LOCKED</span></div>
          <div className="step"><div className="step-icon"><Bot size={17} /></div><div><strong>Ask questions about your code</strong><p>Explore answers grounded in source references.</p></div><span className="step-state muted">LOCKED</span></div>
        </section>
        <section className="panel architecture">
          <div className="panel-heading"><div><h3>CodeAtlas intelligence</h3><p>How the product will work.</p></div><span className="live-dot" /></div>
          <div className="architecture-flow">
            <div className="flow-node"><Github size={17} /><div><strong>Repository</strong><span>Source code</span></div></div>
            <div className="flow-connector" />
            <div className="flow-node"><GitFork size={17} /><div><strong>Code analysis</strong><span>Files & relationships</span></div></div>
            <div className="flow-connector" />
            <div className="flow-node accent-node"><Sparkles size={17} /><div><strong>Code intelligence</strong><span>Search, graph & AI</span></div><ArrowUpRight size={15} /></div>
          </div>
          <div className="architecture-footer"><span>MODULAR MONOLITH</span><span>FOUNDATION v0.1</span></div>
        </section>
      </div>
      <footer className="footer"><span>CodeAtlas <span className="footer-dot">·</span> Built to make code make sense.</span><span>Foundation preview <span className="footer-dot">·</span> v0.1.0</span></footer>
    </section>
  );
}

export function Stat({ icon, label, value, note, compact = false }: { icon: ReactNode; label: string; value: string; note: string; compact?: boolean }) {
  return <div className="stat-card"><div className="stat-top"><span className="stat-icon">{icon}</span><span className="stat-label">{label}</span></div><div className={`stat-value ${compact ? 'compact' : ''}`}>{value}</div><div className="stat-note">{note}</div></div>;
}
