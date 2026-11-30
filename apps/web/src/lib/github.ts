const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

export type ParsedRepository = { ok: true; owner: string; repo: string } | { ok: false; message: string };

/**
 * Accepts `owner/repo` or a GitHub URL (https://github.com/owner/repo, with
 * or without `.git`, a trailing slash, or extra path segments).
 */
export function parseRepositoryInput(input: string): ParsedRepository {
  let value = input.trim();

  if (value.length === 0) {
    return { ok: false, message: 'Enter a repository as owner/name or a GitHub URL.' };
  }

  const url = value.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/(.+)$/i);
  if (url) {
    value = url[1]!;
  }

  const [owner = '', rawRepo = ''] = value.split(/[/?#]/);
  const repo = rawRepo.replace(/\.git$/i, '');

  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') {
    return { ok: false, message: 'Enter a repository as owner/name or a GitHub URL.' };
  }

  return { ok: true, owner, repo };
}
