import { useEffect } from 'react';

export const APP_TITLE = 'CodeAtlas';

/** Sets the browser tab title (`<page> · CodeAtlas`), so tabs and history entries are distinguishable. */
export function useDocumentTitle(page: string | null) {
  useEffect(() => {
    document.title = page ? `${page} · ${APP_TITLE}` : APP_TITLE;
  }, [page]);
}

const SECTIONS: Record<string, string> = {
  architecture: 'Architecture',
  code: 'Code',
  symbols: 'Symbols',
  dependencies: 'Dependency graph',
  assistant: 'Assistant',
};

/** The repository section named by a `/repositories/:id/<section>` path, or Overview. */
export function repositorySection(pathname: string): string {
  const section = pathname.split('/').filter(Boolean)[2];
  return (section && SECTIONS[section]) || 'Overview';
}
