import type { ReactNode } from 'react';
import {
  Activity, ArrowUpRight, Bot, Boxes, ChevronDown,
  Code2, GitBranch, GitFork, Github, ShieldCheck, Sparkles,
} from 'lucide-react';
import { Link } from 'react-router';

/**
 * The home dashboard. Its workspace summary is still a placeholder (not
 * connected to real data); repositories and their analyses live under
 * Repositories.
 */
export function DashboardPage() {
  return (
    <section className="page">
      <div className="welcome-row">
        <div>
          <div className="eyebrow"><Sparkles size={14} /> YOUR CODEBASE, UNDERSTOOD</div>
          <h1>Good morning.</h1>
          <p className="subtitle">Get a clearer picture of how your software fits together.</p>
        </div>
        <Link to="/repositories" className="primary-button" style={{ textDecoration: 'none' }}><Github size={17} /> Add a repository</Link>
      </div>

      <div className="notice">
        <div className="notice-icon"><Activity size={17} /></div>
        <div><strong>This dashboard's workspace summary is not connected to your data yet.</strong><p>Add a public GitHub repository under Repositories to ingest and analyze it. Each repository has Architecture, Code, Symbols and Dependencies views of its latest analysis. JavaScript and TypeScript are the only analyzed languages.</p></div>
      </div>

      <div className="section-heading"><div><h2>Workspace overview</h2><p>Your repository intelligence at a glance.</p></div><button className="quiet-button" disabled>Last 7 days <ChevronDown size={14} /></button></div>

      <div className="stats-grid">
        <Stat icon={<Github size={17} />} label="Repositories" value="—" note="See Repositories" />
        <Stat icon={<Code2 size={17} />} label="Files analyzed" value="—" note="Shown per repository" />
        <Stat icon={<GitBranch size={17} />} label="Dependencies" value="—" note="Shown per repository" />
        <Stat icon={<ShieldCheck size={17} />} label="Analysis status" value="—" note="Shown per repository" compact />
      </div>

      <div className="content-grid">
        <section className="panel getting-started">
          <div className="panel-heading"><div><h3>Get started with CodeAtlas</h3><p>Your path to understanding a codebase.</p></div><span className="step-count">3 STEPS</span></div>
          <div className="step"><div className="step-icon"><Github size={17} /></div><div><strong>Add a GitHub repository</strong><p>Enter a public repository's owner/name or GitHub URL under Repositories.</p></div><span className="step-state">AVAILABLE</span></div>
          <div className="step"><div className="step-icon"><Boxes size={17} /></div><div><strong>Analyze its structure</strong><p>Map files, symbols, imports, and dependencies.</p></div><span className="step-state">AVAILABLE</span></div>
          <div className="step"><div className="step-icon"><Bot size={17} /></div><div><strong>Ask questions about your code</strong><p>Answers grounded in source references. Not implemented yet.</p></div><span className="step-state muted">PLANNED</span></div>
        </section>
        <section className="panel architecture">
          <div className="panel-heading"><div><h3>CodeAtlas intelligence</h3><p>How CodeAtlas works today, and what is planned.</p></div><span className="live-dot" /></div>
          <div className="architecture-flow">
            <div className="flow-node"><Github size={17} /><div><strong>Repository</strong><span>Source code</span></div></div>
            <div className="flow-connector" />
            <div className="flow-node"><GitFork size={17} /><div><strong>Code analysis</strong><span>Files & relationships</span></div></div>
            <div className="flow-connector" />
            <div className="flow-node accent-node"><Sparkles size={17} /><div><strong>Code intelligence</strong><span>Search, graph & architecture · AI planned</span></div><ArrowUpRight size={15} /></div>
          </div>
          <div className="architecture-footer"><span>MODULAR MONOLITH</span><span>v0.1</span></div>
        </section>
      </div>
      <footer className="footer"><span>CodeAtlas <span className="footer-dot">·</span> Built to make code make sense.</span><span>Code intelligence preview <span className="footer-dot">·</span> v0.1.0</span></footer>
    </section>
  );
}

export function Stat({ icon, label, value, note, compact = false }: { icon: ReactNode; label: string; value: string; note: string; compact?: boolean }) {
  return <div className="stat-card"><div className="stat-top"><span className="stat-icon">{icon}</span><span className="stat-label">{label}</span></div><div className={`stat-value ${compact ? 'compact' : ''}`}>{value}</div><div className="stat-note">{note}</div></div>;
}
