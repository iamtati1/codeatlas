import { NavLink } from 'react-router';

/** Overview · Architecture · Code · Symbols · Dependency graph · Assistant navigation for one repository. */
export function RepositoryTabs({ repositoryId }: { repositoryId: string }) {
  const base = `/repositories/${repositoryId}`;
  const className = ({ isActive }: { isActive: boolean }) => `tab ${isActive ? 'active' : ''}`;

  return (
    <nav className="repository-tabs" aria-label="Repository sections">
      <NavLink to={base} end className={className}>Overview</NavLink>
      <NavLink to={`${base}/architecture`} className={className}>Architecture</NavLink>
      <NavLink to={`${base}/code`} className={className}>Code</NavLink>
      <NavLink to={`${base}/symbols`} className={className}>Symbols</NavLink>
      <NavLink to={`${base}/dependencies`} className={className}>Dependency graph</NavLink>
      <NavLink to={`${base}/assistant`} className={className}>Assistant</NavLink>
    </nav>
  );
}
