import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from '../test-support/database.js';

/** In-memory GitHub: per-repository files, optional hidden paths (truncated tree). */
const github = vi.hoisted(() => ({
    repositories: new Map<string, Map<string, string>>(),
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
            githubRepositoryId: 7_000 + [...github.repositories.keys()].indexOf(repo),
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
});

const { createApp } = await import('../app.js');
const { ingestRepository } = await import('../services/repository-ingestion.js');

const OWNER = 'owner@example.test';
const STRANGER = 'stranger@example.test';

/**
 * a <-> b at runtime (a cycle), a -> types type-only, b -> c twice,
 * t1 <-> t2 only through type imports, a separate island, a self-import,
 * an external package imported twice, an unresolved import, a JSON
 * target, and a file that later drops out of a truncated tree.
 */
const FIXTURE: Record<string, string> = {
    'src/a.ts': [
        "import { b } from './b';",
        "import type { Shape } from './types';",
        "import React from 'react';",
        "import { useState } from 'react';",
        "import missing from './missing';",
        "import './a';",
        "import config from '../package.json';",
        "import { old } from './legacy';",
        'export const a = (): string => b;',
        '',
    ].join('\n'),
    'src/b.ts': "import { a } from './a';\nimport { c } from './c';\nimport { other } from './c';\nexport const b = 'b';\n",
    'src/c.ts': 'export const c = 1;\nexport const other = 2;\n',
    'src/types.ts': 'export interface Shape { size: number }\n',
    'src/t1.ts': "import type { Two } from './t2';\nexport interface One { two?: Two }\n",
    'src/t2.ts': "import type { One } from './t1';\nexport interface Two { one?: One }\n",
    'src/legacy.ts': 'export const old = true;\n',
    'island/x.ts': "import { y } from './y';\nexport const x = y;\n",
    'island/y.ts': 'export const y = 1;\n',
    'package.json': '{ "name": "fixture" }\n',
    'README.md': '# Fixture\n',
};

let schema: TestSchema;
let ownerId: string;
let repoCounter = 0;
const log = { error: vi.fn() };

function appAs(email: string | null, options: { pool?: Pool; graphStatementTimeoutMs?: number } = {}) {
    return createApp({ pool: options.pool ?? schema.pool, identity: email ? { email } : null, log, graphStatementTimeoutMs: options.graphStatementTimeoutMs });
}

async function ingestFixture(files: Record<string, string>) {
    const repo = `deps-${++repoCounter}`;
    github.repositories.set(repo, new Map(Object.entries(files)));
    const result = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo });
    return { repo, ...result, files: github.repositories.get(repo)! };
}

const api = (repositoryId: string, suffix: string) => `/api/v1/repositories/${repositoryId}${suffix}`;
const paths = (edges: { path: string }[]) => edges.map((edge) => edge.path);

describe.skipIf(!TEST_DATABASE_URL)('dependency graph API (PostgreSQL)', () => {
    let fixture: Awaited<ReturnType<typeof ingestFixture>>;
    let owner: ReturnType<typeof appAs>;
    const focus = (path: string, repositoryId = fixture.repositoryId) =>
        request(owner).get(api(repositoryId, '/dependencies/file')).query({ path });

    beforeAll(async () => {
        schema = await createTestSchema();
        const user = await schema.pool.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [OWNER]);
        ownerId = user.rows[0].id;
        await schema.pool.query('INSERT INTO users (email) VALUES ($1)', [STRANGER]);
        owner = appAs(OWNER);
        fixture = await ingestFixture(FIXTURE);
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    describe('one file', () => {
        it('returns outgoing edges with merged references, type-only flags, statuses and cycle membership', async () => {
            const response = await focus('src/a.ts');
            expect(response.status).toBe(200);
            const body = response.body;

            expect(body.snapshot).toMatchObject({ runId: fixture.analysisRunId, treeTruncated: false });
            expect(body.file).toEqual({ path: 'src/a.ts', status: 'analyzed', language: 'typescript' });

            expect(paths(body.outgoing.edges)).toEqual(['package.json', 'src/b.ts', 'src/legacy.ts', 'src/types.ts']);
            expect(body.outgoing).toMatchObject({ total: 4, complete: true });
            const [json, b, , types] = body.outgoing.edges;
            expect(json.status).not.toBe('analyzed');
            expect(b).toMatchObject({ mutual: true, inCycle: true, typeOnly: false, referenceCount: 1, lines: [1] });
            expect(types).toMatchObject({ mutual: false, inCycle: false, typeOnly: true, specifiers: ['./types'] });

            expect(paths(body.incoming.edges)).toEqual(['src/b.ts']);
            expect(body.incoming.edges[0]).toMatchObject({ mutual: true, inCycle: true });

            expect(body.selfReferences).toEqual([{ specifier: './a', kind: 'import', lines: [6] }]);
            expect(body.unresolved).toEqual({
                total: 1,
                complete: true,
                references: [{ specifier: './missing', kind: 'import', typeOnly: false, lines: [5] }],
            });
            expect(body.external).toEqual({
                total: 1,
                complete: true,
                specifiers: [{ specifier: 'react', kinds: ['import'], count: 2, lines: [3, 4] }],
            });
            expect(body.cycle).toEqual({
                computed: true,
                inCycle: true,
                size: 2,
                typeOnlyDependent: false,
                paths: ['src/a.ts', 'src/b.ts'],
                complete: true,
            });
        });

        it('merges several imports of one file into one edge', async () => {
            const response = await focus('src/b.ts');
            const c = response.body.outgoing.edges.find((edge: { path: string }) => edge.path === 'src/c.ts');
            expect(c).toMatchObject({ referenceCount: 2, lines: [2, 3], specifiers: ['./c'], inCycle: false, mutual: false });
            expect(response.body.outgoing.total).toBe(2);
        });

        it('flags a cycle that exists only through type imports', async () => {
            const response = await focus('src/t1.ts');
            expect(response.body.cycle).toMatchObject({ inCycle: true, typeOnlyDependent: true, paths: ['src/t1.ts', 'src/t2.ts'] });
            expect(response.body.outgoing.edges[0]).toMatchObject({ path: 'src/t2.ts', typeOnly: true, inCycle: true, mutual: true });
        });

        it('reports files outside any cycle and files with no internal dependencies', async () => {
            const c = await focus('src/c.ts');
            expect(paths(c.body.incoming.edges)).toEqual(['src/b.ts']);
            expect(c.body.outgoing).toEqual({ total: 0, complete: true, edges: [] });
            expect(c.body.cycle).toMatchObject({ computed: true, inCycle: false, size: 0, paths: [] });

            const readme = await focus('README.md');
            expect(readme.status).toBe(200);
            expect(readme.body.incoming.total + readme.body.outgoing.total).toBe(0);
        });

        it('keeps edges to files left over from a truncated tree, marked not_in_snapshot', async () => {
            const repo = await ingestFixture({
                'a.ts': "import { old } from './legacy';\nexport const a = old;\n",
                'legacy.ts': 'export const old = 1;\n',
            });
            github.hidden.add(`${repo.repo}:legacy.ts`);
            await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: repo.repo });

            const response = await focus('a.ts', repo.repositoryId);
            expect(response.body.snapshot.treeTruncated).toBe(true);
            expect(response.body.outgoing.edges).toEqual([
                expect.objectContaining({ path: 'legacy.ts', status: 'not_in_snapshot' }),
            ]);

            const legacy = await focus('legacy.ts', repo.repositoryId);
            expect(legacy.body.file.status).toBe('not_in_snapshot');
            expect(paths(legacy.body.incoming.edges)).toEqual(['a.ts']);
        });

        it('validates the path', async () => {
            expect((await request(owner).get(api(fixture.repositoryId, '/dependencies/file'))).status).toBe(400);
            expect((await focus('../etc/passwd')).body.error.code).toBe('invalid_request');
            expect((await focus('src/nope.ts')).body.error.code).toBe('file_not_found');
            expect((await focus('src')).body.error.code).toBe('file_not_found');
        });
    });

    describe('repository view', () => {
        it('returns the whole graph with degrees, cycles and totals when it fits', async () => {
            const response = await request(owner).get(api(fixture.repositoryId, '/dependencies'));
            expect(response.status).toBe(200);
            const body = response.body;

            expect(body.complete).toBe(true);
            expect(body.cyclesComputed).toBe(true);
            expect(body.topFiles).toEqual([]);
            expect(body.totals).toEqual({
                nodes: 10,
                edges: 9, // a->{b,types,package.json,legacy}, b->{a,c}, t1<->t2, x->y
                filesWithoutEdges: 1, // README.md
                references: { resolved: 11, unresolved: 1, external: 2 },
                cycles: 2,
            });
            expect(body.cycles).toEqual([
                { id: 1, size: 2, typeOnlyDependent: false, complete: true, paths: ['src/a.ts', 'src/b.ts'] },
                { id: 2, size: 2, typeOnlyDependent: true, complete: true, paths: ['src/t1.ts', 'src/t2.ts'] },
            ]);

            const node = (path: string) => body.nodes.find((entry: { path: string }) => entry.path === path);
            expect(body.nodes.map((entry: { path: string }) => entry.path)).toEqual([
                'island/x.ts', 'island/y.ts', 'package.json', 'src/a.ts', 'src/b.ts',
                'src/c.ts', 'src/legacy.ts', 'src/t1.ts', 'src/t2.ts', 'src/types.ts',
            ]);
            expect(node('src/a.ts')).toMatchObject({ incoming: 1, outgoing: 4, cycleId: 1, status: 'analyzed' });
            expect(node('island/x.ts')).toMatchObject({ incoming: 0, outgoing: 1, cycleId: null });

            const edge = (source: string, target: string) =>
                body.edges.find((entry: { source: string; target: string }) => entry.source === source && entry.target === target);
            expect(edge('src/a.ts', 'src/b.ts')).toMatchObject({ cycleId: 1, typeOnly: false });
            expect(edge('src/a.ts', 'src/types.ts')).toMatchObject({ cycleId: null, typeOnly: true });
            expect(edge('src/b.ts', 'src/c.ts')).toMatchObject({ referenceCount: 2, cycleId: null });
        });

        it('returns an empty graph for a repository without internal imports', async () => {
            const repo = await ingestFixture({ 'only.ts': "import fs from 'node:fs';\nexport const x = fs;\n" });
            const response = await request(owner).get(api(repo.repositoryId, '/dependencies'));
            expect(response.body).toMatchObject({
                complete: true,
                nodes: [],
                edges: [],
                cycles: [],
                totals: { nodes: 0, edges: 0, filesWithoutEdges: 1, cycles: 0, references: { external: 1 } },
            });
        });
    });

    describe('limits', () => {
        it('stops returning the full graph above 500 nodes and caps neighbors at 200', async () => {
            const files: Record<string, string> = {};
            const lines: string[] = [];
            for (let index = 0; index < 501; index++) {
                const name = `m${String(index).padStart(3, '0')}`;
                files[`mods/${name}.ts`] = `export const ${name} = ${index};\n`;
                lines.push(`import { ${name} } from './mods/${name}';`);
            }
            files['hub.ts'] = `${lines.join('\n')}\nexport const hub = 1;\n`;
            const repo = await ingestFixture(files);

            const overview = await request(owner).get(api(repo.repositoryId, '/dependencies'));
            expect(overview.body).toMatchObject({ complete: false, nodes: [], edges: [], cyclesComputed: true, cycles: [] });
            expect(overview.body.totals).toMatchObject({ nodes: 502, edges: 501, cycles: 0 });
            expect(overview.body.topFiles).toHaveLength(50);
            expect(overview.body.topFiles[0]).toEqual({ path: 'hub.ts', incoming: 0, outgoing: 501 });
            expect(overview.body.topFiles[1]).toEqual({ path: 'mods/m000.ts', incoming: 1, outgoing: 0 });

            const hub = await focus('hub.ts', repo.repositoryId);
            expect(hub.body.outgoing).toMatchObject({ total: 501, complete: false });
            expect(hub.body.outgoing.edges).toHaveLength(200);
            expect(hub.body.outgoing.edges[199].path).toBe('mods/m199.ts');
        }, 120_000);

        it('returns 503 graph_timeout when a graph statement exceeds the timeout', async () => {
            // Delay the first dependency statement past a 50 ms limit.
            let delayed = false;
            const slowPool = {
                connect: async () => {
                    const client = await schema.pool.connect();
                    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
                    (client as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) => {
                        if (!delayed && typeof text === 'string' && text.includes('dependency_edges')) {
                            delayed = true;
                            return query('SELECT pg_sleep(1)').then(() => query(text, ...rest));
                        }
                        return query(text, ...rest);
                    };
                    return client as PoolClient;
                },
                query: schema.pool.query.bind(schema.pool),
            } as unknown as Pool;

            const response = await request(appAs(OWNER, { pool: slowPool, graphStatementTimeoutMs: 50 })).get(
                api(fixture.repositoryId, '/dependencies')
            );
            expect(response.status).toBe(503);
            expect(response.body.error.code).toBe('graph_timeout');
        });
    });

    describe('snapshots and ownership', () => {
        it('serves the last successful run when a newer run failed, and not_analyzed when none succeeded', async () => {
            await schema.pool.query(
                `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at, completed_at, error_summary)
                 VALUES ($1, 'newer', 'v', 'failed', now(), now(), 'boom')`,
                [fixture.repositoryId]
            );
            for (const suffix of ['/dependencies', '/dependencies/file?path=src/a.ts']) {
                const response = await request(owner).get(api(fixture.repositoryId, suffix));
                expect(response.status, suffix).toBe(200);
                expect(response.body.snapshot.runId).toBe(fixture.analysisRunId);
            }

            const repository = await schema.pool.query(
                `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url)
                 VALUES ($1, 99998, 'codeatlas/never', 'main', 'public', 'https://github.com/codeatlas/never') RETURNING id`,
                [ownerId]
            );
            for (const suffix of ['/dependencies', '/dependencies/file?path=a.ts']) {
                const response = await request(owner).get(api(repository.rows[0].id, suffix));
                expect(response.status, suffix).toBe(404);
                expect(response.body.error).toMatchObject({ code: 'not_analyzed', details: { latestRunStatus: null } });
            }
        });

        it('switches to the new run after re-ingestion, and drops edges to removed files', async () => {
            const repo = await ingestFixture({ 'a.ts': "import { b } from './b';\n", 'b.ts': 'export const b = 1;\n' });
            const before = await focus('a.ts', repo.repositoryId);
            expect(paths(before.body.outgoing.edges)).toEqual(['b.ts']);

            repo.files.delete('b.ts');
            const second = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: repo.repo });
            const after = await focus('a.ts', repo.repositoryId);
            expect(after.body.snapshot.runId).toBe(second.analysisRunId);
            expect(after.body.outgoing.edges).toEqual([]);
            expect(after.body.unresolved.references).toEqual([expect.objectContaining({ specifier: './b' })]);
            expect((await focus('b.ts', repo.repositoryId)).body.error.code).toBe('file_not_found');
        });

        it("hides another user's repository and rejects malformed ids and anonymous requests", async () => {
            const stranger = appAs(STRANGER);
            for (const suffix of ['/dependencies', '/dependencies/file?path=src/a.ts']) {
                const response = await request(stranger).get(api(fixture.repositoryId, suffix));
                expect(response.status, suffix).toBe(404);
                expect(response.body.error.code).toBe('repository_not_found');
                expect((await request(owner).get(api('not-a-uuid', suffix))).status).toBe(404);
                expect((await request(appAs(null)).get(api(fixture.repositoryId, suffix))).status).toBe(401);
            }
        });
    });
});
