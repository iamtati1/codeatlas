import { useEffect, useState } from 'react';
import {
  Activity, ArrowUpRight, Bot, Boxes, ChevronDown, CircleHelp,
  Code2, GitBranch, GitFork, Github, LayoutDashboard, Search,
  Settings2, ShieldCheck, Sparkles, Workflow,
} from 'lucide-react';

const API_URL = 'http://localhost:4000';

type Health = { status: string; service: string };

const navItems = [
  { label: 'Overview', icon: LayoutDashboard, active: true },
  { label: 'Repositories', icon: Github },
  { label: 'Dependency graph', icon: Workflow },
  { label: 'AI assistant', icon: Bot },
];

function App() {
  const [health, setHealth] = useState<'checking' | 'online' | 'offline'>('checking');

  useEffect(() => {
    fetch(`${API_URL}/api/health`)
      .then((response) => {
        if (!response.ok) throw new Error('API unavailable');
        return response.json() as Promise<Health>;
      })
      .then(() => setHealth('online'))
      .catch(() => setHealth('offline'));
  }, []);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark"><Workflow size={19} /></div>
          <span>codeatlas</span>
          <span className="brand-beta">BETA</span>
        </div>
        <div className="workspace-switcher">
          <div className="workspace-avatar">T</div>
          <div className="workspace-copy"><strong>Personal workspace</strong><span>Free plan</span></div>
          <ChevronDown size={15} />
        </div>
        <div className="nav-label">WORKSPACE</div>
        <nav>
          {navItems.map(({ label, icon: Icon, active }) => (
            <button className={`nav-item ${active ? 'active' : ''}`} key={label}>
              <Icon size={17} /><span>{label}</span>{label === 'AI assistant' && <span className="soon">SOON</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button className="nav-item"><Settings2 size={17} /><span>Settings</span></button>
          <button className="nav-item"><CircleHelp size={17} /><span>Help & feedback</span></button>
          <div className="profile">
            <div className="profile-avatar">TB</div>
            <div className="profile-copy"><strong>Your workspace</strong><span>Local preview</span></div>
            <ChevronDown size={15} />
          </div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumbs">Workspace <span>/</span> <strong>Overview</strong></div>
          <div className="top-actions">
            <div className={`api-status ${health}`}><span />API {health === 'online' ? 'connected' : health === 'offline' ? 'offline' : 'checking'}</div>
            <button className="icon-button" aria-label="Search"><Search size={17} /></button>
            <button className="icon-button" aria-label="Settings"><Settings2 size={17} /></button>
          </div>
        </header>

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
      </main>
    </div>
  );
}

function Stat({ icon, label, value, note, compact = false }: { icon: React.ReactNode; label: string; value: string; note: string; compact?: boolean }) {
  return <div className="stat-card"><div className="stat-top"><span className="stat-icon">{icon}</span><span className="stat-label">{label}</span></div><div className={`stat-value ${compact ? 'compact' : ''}`}>{value}</div><div className="stat-note">{note}</div></div>;
}

export default App;
