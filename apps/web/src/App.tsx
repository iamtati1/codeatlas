import { BrowserRouter, Route, Routes } from 'react-router';
import { AppShell } from './components/AppShell';
import { DemoGate } from './components/DemoGate';
import { EmptyState } from './components/states';
import { DashboardPage } from './pages/DashboardPage';
import { DependencyGraphPage } from './pages/DependencyGraphPage';
import { RepositoriesPage } from './pages/RepositoriesPage';
import { RepositoryArchitecturePage } from './pages/RepositoryArchitecturePage';
import { RepositoryAssistantPage } from './pages/RepositoryAssistantPage';
import { RepositoryCodePage } from './pages/RepositoryCodePage';
import { RepositoryDependenciesPage } from './pages/RepositoryDependenciesPage';
import { RepositoryPage } from './pages/RepositoryPage';
import { RepositorySymbolsPage } from './pages/RepositorySymbolsPage';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<DashboardPage />} />
        <Route path="repositories" element={<RepositoriesPage />} />
        <Route path="graph" element={<DependencyGraphPage />} />
        <Route path="repositories/:repositoryId" element={<RepositoryPage />} />
        <Route path="repositories/:repositoryId/architecture" element={<RepositoryArchitecturePage />} />
        <Route path="repositories/:repositoryId/code" element={<RepositoryCodePage />} />
        <Route path="repositories/:repositoryId/symbols" element={<RepositorySymbolsPage />} />
        <Route path="repositories/:repositoryId/dependencies" element={<RepositoryDependenciesPage />} />
        <Route path="repositories/:repositoryId/assistant" element={<RepositoryAssistantPage />} />
        <Route path="*" element={<section className="page"><EmptyState title="Page not found" /></section>} />
      </Route>
    </Routes>
  );
}

function App() {
  return (
    <BrowserRouter>
      <DemoGate>
        <AppRoutes />
      </DemoGate>
    </BrowserRouter>
  );
}

export default App;
