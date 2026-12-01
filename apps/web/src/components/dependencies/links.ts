/** URL builders shared by the dependency views. */
export interface DependencyLinks {
  /** The dependency view focused on `path`, keeping the type-only filter. */
  focus: (path: string) => string;
  /** The repository-wide dependency view. */
  overview: () => string;
  /** The code explorer at a file and optional line. */
  source: (path: string, line?: number) => string;
}

export function dependencyLinks(repositoryId: string, hideTypeOnly: boolean): DependencyLinks {
  const base = `/repositories/${repositoryId}`;
  const withQuery = (path: string, params: Record<string, string | undefined>) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, value);
    const query = search.toString();
    return query ? `${path}?${query}` : path;
  };
  const types = hideTypeOnly ? 'hide' : undefined;

  return {
    focus: (path) => withQuery(`${base}/dependencies`, { file: path, types }),
    overview: () => withQuery(`${base}/dependencies`, { types }),
    source: (path, line) => withQuery(`${base}/code`, { file: path, line: line === undefined ? undefined : String(line) }),
  };
}
