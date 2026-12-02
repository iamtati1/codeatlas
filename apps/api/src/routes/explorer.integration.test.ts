
import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from '../test-support/database.js';

/** In-memory GitHub: per-repository files, optional hidden paths (truncated tree). */
const github = vi.hoisted(() => ({
    repositories: new Map<string, Map<string, string | { size: number }>>(),
    hidden: new Set<string>(),
}));

vi.mock('../services/github.js', () => {
    const blobSha = (content: string) => createHash('sha1').update(content).digest('hex');
    const files = (repo: string) => {
        const found = github.repositories.get(repo);
        if (!found) throw new Error(`Not Found: ${repo}`);
        return found;
    };

    return {
        getPublicRepository: async (owner: string, repo: string) => ({
            githubRepositoryId: 9_000 + [...github.repositories.keys()].indexOf(repo),
            owner,
            name: repo,
            fullName: `${owner}/${repo}`,
            description: null,
            defaultBranch: 'main',
            visibility: 'public',
            htmlUrl: `https://github.com/${owner}/${repo}`,
        }),
        getRepositoryFileTree: async (_owner: string, repo: string) => {
            const entries = [...files(repo)].filter(([path]) => !github.hidden.has(`${repo}:${path}`));
            return {
                files: entries.map(([path, content]) =>
                    typeof content === 'string'
                        ? { path, sha: blobSha(content), size: Buffer.byteLength(content) }
                        : { path, sha: blobSha(`oversized:${path}`), size: content.size }
                ),
                truncated: entries.length < files(repo).size,
                commitSha: `commit-${Date.now()}-${Math.random()}`,
            };
        },
        getGitHubBlobContent: async (_owner: string, repo: string, sha: string) => {
            const content = [...files(repo).values()].find((value) => typeof value === 'string' && blobSha(value) === sha);
            if (typeof content !== 'string') throw new Error(`Unknown blob ${sha}`);
            return Buffer.from(content, 'utf8');
        },
    };
});

const { createApp } = await import('../app.js');
const { ingestRepository } = await import('../services/repository-ingestion.js');
const { withReadSnapshot } = await import('../database/read-snapshot.js');
const { getFileContent, listDirectory, resolveExplorerContext } = await import('../services/explorer-queries.js');

const OWNER = 'owner@example.test';
const STRANGER = 'stranger@example.test';

const BIG = `${Array.from({ length: 250 }, (_, index) => `export const value${index} = ${index};`).join('\n')}\n`;
const CRLF = 'export function windows(): void {}\r\n\r\nexport const after = 1;\r\n';

const FIXTURE: Record<string, string | { size: number }> = {
    'src/index.ts': [
        "import { a } from './lib/a';",
        "import React from 'react';",
        "import missing from './missing';",
        '',
        'export function main(): string {',
        '    return a();',
        '}',
        '',
        'export class Service {',
        '    run(): void {}',
        '}',
        '',
    ].join('\n'),
    'src/lib/a.ts': "import { b } from './b';\n\nexport const a = (): string => b();\n",
    'src/lib/b.ts': 'export function b(): string {\n    return "b";\n}\n',
    'src/lib/deep/x/y/z.ts': 'export const deep = true;\n',
    'src/big.ts': BIG,
    'src/crlf.ts': CRLF,
    'src/empty.ts': '',
    'src/names.ts': 'export const percent_value = 1;\nexport const percentXvalue = 2;\n',
    'assets/logo.bin': '\u0000\u0001binary',
    'huge.ts': { size: 2_000_000 },
    'README.md': '# Fixture\n',
    'Zeta.ts': 'export const zeta = 1;\n',
};

let schema: TestSchema;
let ownerId: string;
let repoCounter = 0;
const log = { error: vi.fn() };

function appAs(email: string | null) {
    return createApp({ pool: schema.pool, identity: email ? { email } : null, log });
}

async function ingestFixture(files: Record<string, string | { size: number }> = FIXTURE) {
    const repo = `explorer-${++repoCounter}`;
    github.repositories.set(repo, new Map(Object.entries(files)));
    const result = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo });
    return { repo, ...result, files: github.repositories.get(repo)! };
}

const api = (repositoryId: string, suffix: string) => `/api/v1/repositories/${repositoryId}${suffix}`;

describe.skipIf(!TEST_DATABASE_URL)('repository explorer (PostgreSQL)', () => {
    let fixture: Awaited<ReturnType<typeof ingestFixture>>;
    let owner: ReturnType<typeof appAs>;

    beforeAll(async () => {
        schema = await createTestSchema();
        const user = await schema.pool.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [OWNER]);
        ownerId = user.rows[0].id;
        await schema.pool.query('INSERT INTO users (email) VALUES ($1)', [STRANGER]);
        owner = appAs(OWNER);
        fixture = await ingestFixture();
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    describe('directory listing', () => {
        it('lists the root: directories first, then files, in C-collation order, with statuses', async () => {
            const response = await request(owner).get(api(fixture.repositoryId, '/tree'));

            expect(response.status).toBe(200);
            expect(response.body.snapshot).toMatchObject({ runId: fixture.analysisRunId });
            expect(response.body.path).toBe('');
            expect(response.body.entries).toEqual([
                { type: 'directory', name: 'assets', path: 'assets', fileCount: 1 },
                { type: 'directory', name: 'src', path: 'src', fileCount: 8 },
                expect.objectContaining({ type: 'file', name: 'README.md', path: 'README.md', status: 'skipped' }),
                expect.objectContaining({ type: 'file', name: 'Zeta.ts', status: 'analyzed', language: 'typescript' }),
                expect.objectContaining({ type: 'file', name: 'huge.ts', status: 'oversized', sizeBytes: 2_000_000 }),
            ]);
            expect(response.body.nextCursor).toBeNull();
        });

        it('lists nested and deep directories one level at a time', async () => {
            const src = await request(owner).get(api(fixture.repositoryId, '/tree')).query({ path: 'src' });
            expect(src.body.entries.map((entry: { name: string; type: string }) => `${entry.type}:${entry.name}`)).toEqual([
                'directory:lib',
                'file:big.ts',
                'file:crlf.ts',
                'file:empty.ts',
                'file:index.ts',
                'file:names.ts',
            ]);
            expect(src.body.entries.find((entry: { name: string }) => entry.name === 'empty.ts').status).toBe('empty');

            const deep = await request(owner).get(api(fixture.repositoryId, '/tree')).query({ path: 'src/lib/deep/x/y' });
            expect(deep.body.entries).toEqual([
                expect.objectContaining({ type: 'file', path: 'src/lib/deep/x/y/z.ts', status: 'analyzed' }),
            ]);

            const assets = await request(owner).get(api(fixture.repositoryId, '/tree')).query({ path: 'assets' });
            expect(assets.body.entries).toEqual([expect.objectContaining({ name: 'logo.bin', status: 'binary' })]);
        });

        it('returns 404 for unknown directories and file paths, and 400 for malformed paths', async () => {
            for (const path of ['nope', 'src/lib/missing', 'src/index.ts']) {
                const response = await request(owner).get(api(fixture.repositoryId, '/tree')).query({ path });
                expect(response.status, path).toBe(404);
                expect(response.body.error.code).toBe('path_not_found');
            }
            for (const path of ['/src', 'src/', 'src/../x', 'src//lib']) {
                expect((await request(owner).get(api(fixture.repositoryId, '/tree')).query({ path })).status, path).toBe(400);
            }
        });

        it('paginates a directory without skipping or repeating entries', async () => {
            const full = (await request(owner).get(api(fixture.repositoryId, '/tree'))).body.entries;
            const collected: unknown[] = [];
            let cursor: string | undefined;

            do {
                const page = await request(owner)
                    .get(api(fixture.repositoryId, '/tree'))
                    .query({ limit: 2, ...(cursor ? { cursor } : {}) });
                expect(page.status).toBe(200);
                expect(page.body.entries.length).toBeLessThanOrEqual(2);
                collected.push(...page.body.entries);
                cursor = page.body.nextCursor ?? undefined;
            } while (cursor);

            expect(collected).toEqual(full);
        });
    });

    describe('file detail and content', () => {
        it('returns metadata, analysis, symbols, references, and dependency counts', async () => {
            const response = await request(owner).get(api(fixture.repositoryId, '/files')).query({ path: 'src/index.ts' });

            expect(response.status).toBe(200);
            expect(response.body.file).toEqual({
                path: 'src/index.ts',
                language: 'typescript',
                sizeBytes: Buffer.byteLength(FIXTURE['src/index.ts'] as string),
                status: 'analyzed',
                contentAvailable: true,
            });
            expect(response.body.analysis).toMatchObject({ status: 'analyzed', symbolCount: 3, moduleReferenceCount: 3 });
            expect(response.body.symbols.map((symbol: { qualifiedName: string; startLine: number }) => [symbol.qualifiedName, symbol.startLine])).toEqual([
                ['main', 5],
                ['Service', 9],
                ['Service.run', 10],
            ]);
            expect(
                response.body.moduleReferences.map((reference: { specifier: string; resolution: string; resolvedPath: string | null }) => [
                    reference.specifier,
                    reference.resolution,
                    reference.resolvedPath,
                ])
            ).toEqual([
                ['./lib/a', 'resolved', 'src/lib/a.ts'],
                ['react', 'external', null],
                ['./missing', 'unresolved', null],
            ]);
            expect(response.body.dependencies).toEqual({ incoming: 0, outgoing: 1, unresolved: 1, external: 1 });

            const a = await request(owner).get(api(fixture.repositoryId, '/files')).query({ path: 'src/lib/a.ts' });
            expect(a.body.dependencies).toMatchObject({ incoming: 1, outgoing: 1 });
        });

        it('reports files without content as unavailable, with a reason', async () => {
            const cases: [string, string][] = [
                ['assets/logo.bin', 'binary'],
                ['huge.ts', 'oversized'],
            ];
            for (const [path, reason] of cases) {
                const detail = await request(owner).get(api(fixture.repositoryId, '/files')).query({ path });
                expect(detail.body.file).toMatchObject({ status: reason, contentAvailable: false });
                expect(detail.body.symbols).toEqual([]);

                const content = await request(owner).get(api(fixture.repositoryId, '/files/content')).query({ path });
                expect(content.status, path).toBe(409);
                expect(content.body.error).toMatchObject({ code: 'content_unavailable', details: { reason } });
            }
        });

        it('rebuilds source exactly, across chunks and with CRLF line endings', async () => {
            for (const path of ['src/big.ts', 'src/crlf.ts', 'src/index.ts']) {
                const response = await request(owner).get(api(fixture.repositoryId, '/files/content')).query({ path });
                expect(response.status, path).toBe(200);
                expect(response.body.content).toBe(FIXTURE[path]);
                expect(response.body.sizeBytes).toBe(Buffer.byteLength(FIXTURE[path] as string));
            }

            const big = await request(owner).get(api(fixture.repositoryId, '/files/content')).query({ path: 'src/big.ts' });
            expect(big.body.lineCount).toBe(251);
            const chunks = await schema.pool.query(
                `SELECT count(*)::int AS n FROM code_chunks c JOIN repository_files rf ON rf.id = c.repository_file_id
                 WHERE rf.repository_id = $1 AND rf.path = 'src/big.ts' AND c.analysis_run_id = $2`,
                [fixture.repositoryId, fixture.analysisRunId]
            );
            expect(chunks.rows[0].n).toBe(3);

            const empty = await request(owner).get(api(fixture.repositoryId, '/files/content')).query({ path: 'src/empty.ts' });
            expect(empty.body).toMatchObject({ content: '', sizeBytes: 0, lineCount: 0 });
        });

        it('refuses to serve content that fails verification', async () => {
            const where = `repository_file_id = (SELECT id FROM repository_files WHERE repository_id = $1 AND path = 'src/big.ts')
                           AND analysis_run_id = $2 AND chunk_index = 1`;
            await schema.pool.query(`UPDATE code_chunks SET content = content || ' ' WHERE ${where}`, [
                fixture.repositoryId,
                fixture.analysisRunId,
            ]);

            try {
                const response = await request(owner).get(api(fixture.repositoryId, '/files/content')).query({ path: 'src/big.ts' });
                expect(response.status).toBe(500);
                expect(response.body.error.code).toBe('content_integrity_error');
                expect(response.body).not.toHaveProperty('content');
                expect(log.error).toHaveBeenCalledWith(expect.stringContaining('failed verification'));
            } finally {
                await schema.pool.query(`UPDATE code_chunks SET content = left(content, -1) WHERE ${where}`, [
                    fixture.repositoryId,
                    fixture.analysisRunId,
                ]);
            }
        });

        it('returns 404 for unknown files and directories given as files', async () => {
            for (const path of ['src/nope.ts', 'src', 'src/lib']) {
                const response = await request(owner).get(api(fixture.repositoryId, '/files')).query({ path });
                expect(response.status, path).toBe(404);
                expect(response.body.error.code).toBe('file_not_found');
            }
            expect((await request(owner).get(api(fixture.repositoryId, '/files'))).status).toBe(400);
        });

        it('returns not_in_snapshot for files left over from a truncated tree', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' });
            github.hidden.add(`${repo.repo}:b.ts`);
            try {
                await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: repo.repo });
            } finally {
                github.hidden.clear();
            }

            const tree = await request(owner).get(api(repo.repositoryId, '/tree'));
            expect(tree.body.entries.find((entry: { name: string }) => entry.name === 'b.ts').status).toBe('not_in_snapshot');

            const content = await request(owner).get(api(repo.repositoryId, '/files/content')).query({ path: 'b.ts' });
            expect(content.status).toBe(409);
            expect(content.body.error.details).toEqual({ reason: 'not_in_snapshot' });
        });
    });

    describe('symbol search', () => {
        it('matches case-insensitive substrings, filters by kind, and treats wildcards literally', async () => {
            const search = (query: Record<string, string>) =>
                request(owner).get(api(fixture.repositoryId, '/symbols')).query(query);

            const service = await search({ q: 'service' });
            expect(service.body.symbols.map((symbol: { qualifiedName: string }) => symbol.qualifiedName)).toEqual([
                'Service',
                'Service.run',
            ]);

            const methods = await search({ q: 'service', kind: 'method' });
            expect(methods.body.symbols.map((symbol: { qualifiedName: string }) => symbol.qualifiedName)).toEqual(['Service.run']);

            const underscore = await search({ q: 'percent_value' });
            expect(underscore.body.symbols.map((symbol: { name: string }) => symbol.name)).toEqual(['percent_value']);

            expect((await search({ q: '%' })).body.symbols).toEqual([]);
            expect((await search({ q: 'nothing-matches' })).body.symbols).toEqual([]);

            expect((await search({ kind: 'nonsense' })).status).toBe(400);
            expect((await search({ q: 'x'.repeat(201) })).status).toBe(400);
            expect((await search({ limit: '101' })).status).toBe(400);
            expect((await search({ cursor: 'garbage!' })).body.error.code).toBe('invalid_cursor');
        });

        it('paginates many identical names stably, without skips or repeats', async () => {
            const files: Record<string, string> = {};
            for (let index = 0; index < 30; index++) {
                files[`pkg/m${String(index).padStart(2, '0')}.ts`] = 'export function shared(): void {}\nexport function shared2(): void {}\n';
            }
            const repo = await ingestFixture(files);
            const seen: string[] = [];
            let cursor: string | undefined;
            let pages = 0;

            do {
                const page = await request(owner)
                    .get(api(repo.repositoryId, '/symbols'))
                    .query({ q: 'shared', limit: 7, ...(cursor ? { cursor } : {}) });
                expect(page.status).toBe(200);
                seen.push(...page.body.symbols.map((symbol: { qualifiedName: string; path: string }) => `${symbol.qualifiedName}@${symbol.path}`));
                cursor = page.body.nextCursor ?? undefined;
                pages++;
            } while (cursor);

            expect(pages).toBe(Math.ceil(60 / 7));
            expect(new Set(seen).size).toBe(60);
            expect(seen.slice(0, 30)).toEqual(Object.keys(files).sort().map((path) => `shared@${path}`));
            expect(seen.slice(30)).toEqual(Object.keys(files).sort().map((path) => `shared2@${path}`));
        });

        it('rejects a cursor after re-ingestion changed the snapshot', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const a1 = 1;\nexport const a2 = 2;\nexport const a3 = 3;\n' });
            const first = await request(owner).get(api(repo.repositoryId, '/symbols')).query({ q: 'a', limit: 1 });
            expect(first.body.nextCursor).toEqual(expect.any(String));

            repo.files.set('a.ts', 'export const a1 = 1;\nexport const a2 = 2;\nexport const a4 = 4;\n');
            await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: repo.repo });

            const stale = await request(owner)
                .get(api(repo.repositoryId, '/symbols'))
                .query({ q: 'a', limit: 1, cursor: first.body.nextCursor });
            expect(stale.status).toBe(409);
            expect(stale.body.error.code).toBe('snapshot_changed');
        });
    });

    describe('snapshot selection and consistency', () => {
        it('serves the latest successful run while a newer run is running or has failed', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const a = 1;\n' });

            for (const status of ['failed', 'running']) {
                await schema.pool.query(
                    `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at, completed_at, error_summary)
                     VALUES ($1, 'newer', 'v', $2::analysis_status, now(), CASE WHEN $2::text = 'failed' THEN now() END,
                             CASE WHEN $2::text = 'failed' THEN 'boom' END)`,
                    [repo.repositoryId, status]
                );
                const tree = await request(owner).get(api(repo.repositoryId, '/tree'));
                expect(tree.status).toBe(200);
                expect(tree.body.snapshot.runId).toBe(repo.analysisRunId);
            }
        });

        it('returns not_analyzed when no run has succeeded', async () => {
            const repository = await schema.pool.query(
                `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url)
                 VALUES ($1, 99999, 'codeatlas/never', 'main', 'public', 'https://github.com/codeatlas/never') RETURNING id`,
                [ownerId]
            );
            const repositoryId = repository.rows[0].id;
            await schema.pool.query(
                `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at, completed_at, error_summary)
                 VALUES ($1, 'c', 'v', 'failed', now(), now(), 'boom')`,
                [repositoryId]
            );

            for (const suffix of ['/tree', '/files?path=a.ts', '/files/content?path=a.ts', '/symbols']) {
                const response = await request(owner).get(api(repositoryId, suffix));
                expect(response.status, suffix).toBe(404);
                expect(response.body.error).toMatchObject({ code: 'not_analyzed', details: { latestRunStatus: 'failed' } });
            }
        });

        it('switches to the new snapshot after re-ingestion', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const first = 1;\n' });
            repo.files.set('a.ts', 'export const second = 2;\n');
            const second = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: repo.repo });

            const detail = await request(owner).get(api(repo.repositoryId, '/files')).query({ path: 'a.ts' });
            expect(detail.body.snapshot.runId).toBe(second.analysisRunId);
            expect(detail.body.symbols.map((symbol: { name: string }) => symbol.name)).toEqual(['second']);
            const content = await request(owner).get(api(repo.repositoryId, '/files/content')).query({ path: 'a.ts' });
            expect(content.body.content).toBe('export const second = 2;\n');
        });

        it('keeps one snapshot for a whole read even if ingestion commits in the middle of it', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const before = 1;\n' });
            repo.files.set('a.ts', 'export const after = 2;\n');
            repo.files.set('new.ts', 'export const added = 3;\n');

            const observed = await withReadSnapshot(schema.pool, async (client) => {
                const context = await resolveExplorerContext(client, repo.repositoryId, ownerId);
                // A whole re-ingestion commits on other connections while this read is open.
                const committed = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: repo.repo });
                const again = await resolveExplorerContext(client, repo.repositoryId, ownerId);
                const tree = await listDirectory(client, again, '', { limit: 50 });
                const content = await getFileContent(client, again, 'a.ts');
                return { context, again, committed, tree, content };
            });

            expect(observed.committed.analysisRunId).not.toBe(observed.context.snapshot.runId);
            expect(observed.again.snapshot.runId).toBe(observed.context.snapshot.runId);
            expect(observed.tree.entries.map((entry) => entry.name)).toEqual(['a.ts']);
            expect(observed.content.content).toBe('export const before = 1;\n');

            // A new read sees the committed snapshot.
            const fresh = await request(owner).get(api(repo.repositoryId, '/tree'));
            expect(fresh.body.snapshot.runId).toBe(observed.committed.analysisRunId);
            expect(fresh.body.entries.map((entry: { name: string }) => entry.name)).toEqual(['a.ts', 'new.ts']);
        });
    });

    describe('statement timeout', () => {
        it('returns 503 query_timeout when an explorer statement exceeds the timeout, and releases the connection', async () => {
            // Arm after the timeout is set, then delay the next statement past a 50 ms limit.
            let armed = false;
            let released = 0;
            const slowPool = {
                connect: async () => {
                    const client = await schema.pool.connect();
                    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
                    const release = client.release.bind(client);
                    (client as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) => {
                        if (typeof text === 'string' && text.includes('statement_timeout')) {
                            armed = true;
                            return query(text, ...rest);
                        }
                        if (armed && typeof text === 'string' && !/^\s*(ROLLBACK|COMMIT)/i.test(text)) {
                            armed = false;
                            return query('SELECT pg_sleep(1)').then(() => query(text, ...rest));
                        }
                        return query(text, ...rest);
                    };
                    (client as unknown as { release: unknown }).release = (...args: unknown[]) => {
                        released += 1;
                        return (release as (...a: unknown[]) => void)(...args);
                    };
                    return client as PoolClient;
                },
                query: schema.pool.query.bind(schema.pool),
            } as unknown as Pool;
            log.error.mockClear();

            for (const suffix of ['/tree', '/symbols?q=a']) {
                armed = false;
                const slow = createApp({ pool: slowPool, identity: { email: OWNER }, log, statementTimeoutMs: 50 });
                const response = await request(slow).get(api(fixture.repositoryId, suffix));
                expect(response.status, suffix).toBe(503);
                expect(response.body.error.code).toBe('query_timeout');
            }
            expect(released).toBe(2);
            expect(log.error).not.toHaveBeenCalled();

            // The default timeout leaves normal reads alone.
            expect((await request(owner).get(api(fixture.repositoryId, '/tree'))).status).toBe(200);
        });
    });

    describe('ownership', () => {
        it("hides another user's repository on every explorer route", async () => {
            const stranger = appAs(STRANGER);

            for (const suffix of ['/tree', '/files?path=src/index.ts', '/files/content?path=src/index.ts', '/symbols?q=a']) {
                const response = await request(stranger).get(api(fixture.repositoryId, suffix));
                expect(response.status, suffix).toBe(404);
                expect(response.body.error.code).toBe('repository_not_found');
            }

            expect((await request(owner).get('/api/v1/repositories/not-a-uuid/tree')).status).toBe(404);
            expect((await request(appAs(null)).get(api(fixture.repositoryId, '/tree'))).status).toBe(401);
        });
    });
});
