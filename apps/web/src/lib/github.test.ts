import { describe, expect, it } from 'vitest';
import { parseRepositoryInput } from './github';

describe('parseRepositoryInput', () => {
  it.each([
    ['octocat/hello-world', 'octocat', 'hello-world'],
    ['  octocat/Hello.World  ', 'octocat', 'Hello.World'],
    ['https://github.com/octocat/hello-world', 'octocat', 'hello-world'],
    ['https://github.com/octocat/hello-world.git', 'octocat', 'hello-world'],
    ['http://www.github.com/octocat/hello-world/tree/main/src', 'octocat', 'hello-world'],
    ['github.com/octocat/hello_world/', 'octocat', 'hello_world'],
  ])('parses %s', (input, owner, repo) => {
    expect(parseRepositoryInput(input)).toEqual({ ok: true, owner, repo });
  });

  it.each(['', '   ', 'octocat', 'octocat/', '-bad/repo', 'bad--owner/repo', 'owner/..', 'owner/has space', 'https://gitlab.com/a/b'])(
    'rejects %j',
    (input) => {
      expect(parseRepositoryInput(input)).toMatchObject({ ok: false });
    }
  );
});
