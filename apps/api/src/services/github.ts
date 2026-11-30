
import { Octokit } from 'octokit';

const octokit = new Octokit();

export interface GitHubRepositoryMetadata {
    githubRepositoryId: number;
    owner: string;
    name: string;
    fullName: string;
    description: string | null;
    defaultBranch: string;
    visibility: string | undefined;
    htmlUrl: string;
}

export interface GitHubFileEntry {
    path: string;
    sha: string;
    size: number | null;
}

export async function getPublicRepository(
    owner: string,
    repo: string
): Promise<GitHubRepositoryMetadata> {
    const { data } = await octokit.rest.repos.get({
        owner,
        repo,
    });

    return {
        githubRepositoryId: data.id,
        owner: data.owner.login,
        name: data.name,
        fullName: data.full_name,
        description: data.description,
        defaultBranch: data.default_branch,
        visibility: data.visibility,
        htmlUrl: data.html_url,
    };
}

export async function getRepositoryFileTree(
    owner: string,
    repo: string
): Promise<{
    files: GitHubFileEntry[];
    truncated: boolean;
    commitSha: string;
}> {
    const repository = await octokit.rest.repos.get({
        owner,
        repo,
    });

    const branch = await octokit.rest.repos.getBranch({
        owner,
        repo,
        branch: repository.data.default_branch,
    });

    const tree = await octokit.rest.git.getTree({
        owner,
        repo,
        tree_sha: branch.data.commit.sha,
        recursive: '1',
    });

    const files = (tree.data.tree ?? [])
        .filter((entry) => entry.type === 'blob' && entry.path && entry.sha)
        .map((entry) => ({
            path: entry.path!,
            sha: entry.sha!,
            size: entry.size ?? null,
        }));

    return {
        files,
        truncated: tree.data.truncated,
        commitSha: branch.data.commit.sha,
    };
}
