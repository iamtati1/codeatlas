import { createHash } from 'node:crypto';

/**
 * In-memory GitHub for integration tests. Use inside `vi.mock('../services/github.js', ...)`:
 *
 *   const github = vi.hoisted(() => ({ repositories: new Map(), hidden: new Set() }));
 *   vi.mock('../services/github.js', async () => (await import('../test-support/github-mock.js')).createGitHubMock(github));
 */
export interface GitHubMockState {
    repositories: Map<string, Map<string, string>>;
    hidden: Set<string>;
}

export function createGitHubMock(state: GitHubMockState) {
    const blobSha = (content: string) => createHash('sha1').update(content).digest('hex');
    const files = (repo: string) => {
        const found = state.repositories.get(repo);
        if (!found) throw new Error(`Not Found: ${repo}`);
        return found;
    };

    return {
        configureGitHub: () => undefined,
        getPublicRepository: async (owner: string, repo: string) => ({
            githubRepositoryId: 3_000 + [...state.repositories.keys()].indexOf(repo),
            owner,
            name: repo,
            fullName: `${owner}/${repo}`,
            description: null,
            defaultBranch: 'main',
            visibility: 'public',
            htmlUrl: `https://github.com/${owner}/${repo}`,
        }),
        getRepositoryFileTree: async (_owner: string, repo: string) => {
            const entries = [...files(repo)].filter(([path]) => !state.hidden.has(`${repo}:${path}`));
            return {
                files: entries.map(([path, content]) => ({ path, sha: blobSha(content), size: Buffer.byteLength(content) })),
                truncated: entries.length < files(repo).size,
                commitSha: `commit-${Date.now()}-${Math.random()}`,
            };
        },
        getGitHubBlobContent: async (_owner: string, repo: string, sha: string) => {
            const content = [...files(repo).values()].find((value) => blobSha(value) === sha);
            if (content === undefined) throw new Error(`Unknown blob ${sha}`);
            return Buffer.from(content, 'utf8');
        },
    };
}
