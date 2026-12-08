import { Bot, Eye, Github, LayoutDashboard, Network, Workflow } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, matchPath, NavLink, Outlet, useLocation } from 'react-router';
import { API_URL } from '../api/client';
import { useDemoAccess } from '../lib/demo-access';

/** Where the Dependency graph destination leads: the open repository's graph, or the repository picker. */
export function dependencyGraphTarget(pathname: string): string {
  const match = matchPath('/repositories/:repositoryId/*', pathname);
  return match?.params.repositoryId ? `/repositories/${match.params.repositoryId}/dependencies` : '/graph';
}

const isGraphPath = (pathname: string) =>
  pathname === '/graph' || matchPath('/repositories/:repositoryId/dependencies', pathname) !== null;

type Health = 'checking' | 'online' | 'offline';

/** How often the API status in the top bar is re-checked. */
export const HEALTH_INTERVAL_MS = 30_000;

/** Sidebar and top bar shared by every page. */
export function AppShell({ healthIntervalMs = HEALTH_INTERVAL_MS }: { healthIntervalMs?: number }) {
  const [health, setHealth] = useState<Health>('checking');
  const { readOnly } = useDemoAccess();
  const location = useLocation();
  const onGraph = isGraphPath(location.pathname);
  const section =
    location.pathname === '/'
      ? 'Overview'
      : onGraph
        ? 'Dependency graph'
        : location.pathname.startsWith('/repositories')
          ? 'Repositories'
          : 'Not found';

  // Re-checked periodically and when the window regains focus, so a stopped
  // or restarted API is reflected without reloading the page.
  useEffect(() => {
    let cancelled = false;
    const check = () =>
      fetch(`${API_URL}/api/health`)
        .then((response) => {
          if (!response.ok) throw new Error('API unavailable');
          if (!cancelled) setHealth('online');
        })
        .catch(() => !cancelled && setHealth('offline'));

    void check();
    const timer = setInterval(() => void check(), healthIntervalMs);
    window.addEventListener('focus', check);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [healthIntervalMs]);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark"><Workflow size={19} aria-hidden="true" /></div>
          <span>codeatlas</span>
          <span className="brand-beta">BETA</span>
        </div>
        <div className="workspace-switcher">
          <div className="workspace-avatar" aria-hidden="true">T</div>
          <div className="workspace-copy"><strong>Personal workspace</strong><span>Local-first</span></div>
        </div>
        <div className="nav-label">WORKSPACE</div>
        {/* Labels are explicit because narrow screens show the icons only. */}
        <nav aria-label="Main">
          <NavLink to="/" end aria-label="Overview" title="Overview" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}>
            <LayoutDashboard size={17} aria-hidden="true" /><span>Overview</span>
          </NavLink>
          <NavLink
            to="/repositories"
            aria-label="Repositories"
            title="Repositories"
            className={({ isActive }) => `nav-item ${isActive && !onGraph ? 'active' : ''}`}
          >
            <Github size={17} aria-hidden="true" /><span>Repositories</span>
          </NavLink>
          {/* Inside a repository this opens its graph; elsewhere it opens the repository picker. */}
          <Link
            to={dependencyGraphTarget(location.pathname)}
            className={`nav-item ${onGraph ? 'active' : ''}`}
            aria-label="Dependency graph"
            aria-current={onGraph ? 'page' : undefined}
            title="Dependency graph: see which files import which"
          >
            <Network size={17} aria-hidden="true" /><span>Dependency graph</span>
          </Link>
          {/* The assistant is per repository (its Assistant tab), so this opens the repository list. */}
          <Link
            to="/repositories"
            className="nav-item"
            aria-label="AI assistant (per repository)"
            title="Choose a repository, then open its Assistant tab"
          >
            <Bot size={17} aria-hidden="true" /><span>AI assistant</span><span className="soon">PER REPO</span>
          </Link>
        </nav>
        <div className="sidebar-bottom">
          <div className="profile">
            <div className="profile-avatar" aria-hidden="true">TB</div>
            <div className="profile-copy"><strong>Your workspace</strong><span>Local preview</span></div>
          </div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumbs">Workspace <span>/</span> <strong>{section}</strong></div>
          <div className="top-actions">
            {readOnly ? (
              <span className="demo-badge" title="Anyone can explore this demo; ingestion and AI answers are turned off.">
                <Eye size={13} aria-hidden="true" /> Read-only demo
              </span>
            ) : null}
            <div className={`api-status ${health}`} role="status" title={`API: ${API_URL}`}>
              <span aria-hidden="true" />API {health === 'online' ? 'connected' : health === 'offline' ? 'offline' : 'checking'}
            </div>
          </div>
        </header>
        <Outlet />
      </main>
    </div>
  );
}
