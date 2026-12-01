import { Bot, ChevronDown, CircleHelp, Github, LayoutDashboard, Search, Settings2, Workflow } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { API_URL } from '../api/client';

type Health = 'checking' | 'online' | 'offline';

/** Sidebar and top bar shared by every page. */
export function AppShell() {
  const [health, setHealth] = useState<Health>('checking');
  const location = useLocation();
  const section = location.pathname.startsWith('/repositories') ? 'Repositories' : 'Overview';

  useEffect(() => {
    fetch(`${API_URL}/api/health`)
      .then((response) => {
        if (!response.ok) throw new Error('API unavailable');
        setHealth('online');
      })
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
          <NavLink to="/" end className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}>
            <LayoutDashboard size={17} /><span>Overview</span>
          </NavLink>
          <NavLink to="/repositories" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}>
            <Github size={17} /><span>Repositories</span>
          </NavLink>
          {/* The graph is per repository (its Dependencies tab), so this opens the repository list. */}
          <Link
            to="/repositories"
            className="nav-item"
            aria-label="Dependency graph (per repository)"
            title="Choose a repository, then open its Dependencies tab"
          >
            <Workflow size={17} /><span>Dependency graph</span><span className="soon">PER REPO</span>
          </Link>
          {/* The assistant is per repository (its Assistant tab), so this opens the repository list. */}
          <Link
            to="/repositories"
            className="nav-item"
            aria-label="AI assistant (per repository)"
            title="Choose a repository, then open its Assistant tab"
          >
            <Bot size={17} /><span>AI assistant</span><span className="soon">PER REPO</span>
          </Link>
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
          <div className="breadcrumbs">Workspace <span>/</span> <strong>{section}</strong></div>
          <div className="top-actions">
            <div className={`api-status ${health}`}><span />API {health === 'online' ? 'connected' : health === 'offline' ? 'offline' : 'checking'}</div>
            <button className="icon-button" aria-label="Search"><Search size={17} /></button>
            <button className="icon-button" aria-label="Settings"><Settings2 size={17} /></button>
          </div>
        </header>
        <Outlet />
      </main>
    </div>
  );
}
