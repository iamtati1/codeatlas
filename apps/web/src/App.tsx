import { BrowserRouter, Route, Routes } from 'react-router';
import { AppShell } from './components/AppShell';
import { EmptyState } from './components/states';
import { DashboardPage } from './pages/DashboardPage';
import { RepositoriesPage } from './pages/RepositoriesPage';
import { RepositoryCodePage } from './pages/RepositoryCodePage';
import { RepositoryPage } from './pages/RepositoryPage';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<DashboardPage />} />
        <Route path="repositories" element={<RepositoriesPage />} />
        <Route path="repositories/:repositoryId" element={<RepositoryPage />} />
        <Route path="repositories/:repositoryId/code" element={<RepositoryCodePage />} />
        <Route path="*" element={<section className="page"><EmptyState title="Page not found" /></section>} />
      </Route>
    </Routes>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}

export default App;
