import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AnalysisResult, AnalyzeFileInput, SourceAnalyzer } from '../analysis/index.js';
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
            githubRepositoryId: 5_000 + [...github.repositories.keys()].indexOf(repo),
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
const { createSourceAnalyzer } = await import('../analysis/index.js');
const { withReadSnapshot } = await import('../database/read-snapshot.js');
const { resolveExplorerContext } = await import('../services/explorer-queries.js');
const { buildArchitectureSummary, loadArchitectureSummary } = await import('../services/architecture-queries.js');

const OWNER = 'owner@example.test';
const STRANGER = 'stranger@example.test';

/**
 * Every file category the overview reports:
 * analyzed (ts, tsx, js, one with syntax errors, one over the symbol limit),
 * failed and timed out (injected), skipped for each analyzer reason,
 * binary, empty, oversized, and files whose language is not recognized.
 */
const FIXTURE: Record<string, string | { size: number }> = {
    'src/index.ts': [
        "import { util } from './util';",
        "import React from 'react';",
        "import { useState } from 'react';",
        "import { readFile } from 'node:fs';",
        "import missing from './missing';",
        'export function main(): number { return util; }',
        'export class Service {',
        '    run(): void {}',
        '}',
        '',
    ].join('\n'),
    'src/util.ts': "import { main } from './index';\nexport const util = 1;\nexport type Id = string;\n",
    'src/view.tsx': "import type { Id } from './util';\nexport function View(): JSX.Element { return <div />; }\n",
    'lib/legacy.js': "import { util } from '../src/util';\nexport function legacy() { return util; }\n",
    'src/many.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n',
    'src/broken.ts': 'export const ok = 1;\nexport function broken( {\n',
    'src/crash.ts': 'export const crash = 1;\n',
    'src/slow.ts': 'export const slow = 1;\n',
    'dist/bundle.js': 'export const bundled = 1;\n',
    'vendor/min.js': 'var a=1;'.repeat(1_500),
    'src/blank.ts': '   \n',
    'README.md': '# Fixture\n',
    'package.json': '{ "name": "fixture" }\n',
    'assets/logo.png': '\u0000\u0001png',
    'src/empty.ts': '',
    'huge.ts': { size: 2_000_000 },
};

/** The real analyzer with a 4-symbol limit, plus an injected failure and time-out. */
function fixtureAnalyzer(): SourceAnalyzer {
    const real = createSourceAnalyzer({ maxSymbolsPerFile: 4 });
    const overrides: Record<string, (input: AnalyzeFileInput) => Promise<AnalysisResult>> = {
        'src/crash.ts': async () => {
            throw new Error('parser crashed <script>');
        },
        'src/slow.ts': async () => ({ status: 'timed_out', language: 'typescript', parseMs: 2_500 }),
    };
    return {
        version: real.version,
        detectLanguage: real.detectLanguage,
        dispose: () => real.dispose(),
        analyze: (input) => overrides[input.path]?.(input) ?? real.analyze(input),
    };
}

let schema: TestSchema;
let ownerId: string;
let repoCounter = 0;
const log = { error: vi.fn() };

const appAs = (email: string | null) => createApp({ pool: schema.pool, identity: email ? { email } : null, log });

async function ingestFixture(files: Record<string, string | { size: number }>) {
    const repo = `architecture-${++repoCounter}`;
    github.repositories.set(repo, new Map(Object.entries(files)));
    const analyzer = fixtureAnalyzer();
    try {
        const result = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo }, { analyzer });
        return { repo, ...result, files: github.repositories.get(repo)! };
    } finally {
        analyzer.dispose();
    }
}

async function reingest(repo: string) {
    const analyzer = fixtureAnalyzer();
    try {
        return await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo }, { analyzer });
    } finally {
        analyzer.dispose();
    }
}

const api = (repositoryId: string) => `/api/v1/repositories/${repositoryId}/architecture`;

describe.skipIf(!TEST_DATABASE_URL)('architecture overview API (PostgreSQL)', () => {
    let fixture: Awaited<ReturnType<typeof ingestFixture>>;
    let owner: ReturnType<typeof appAs>;
    let body: Record<string, any>;

    beforeAll(async () => {
        schema = await createTestSchema();
        const user = await schema.pool.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [OWNER]);
        ownerId = user.rows[0].id;
        await schema.pool.query('INSERT INTO users (email) VALUES ($1)', [STRANGER]);
        owner = appAs(OWNER);
        fixture = await ingestFixture(FIXTURE);
        const response = await request(owner).get(api(fixture.repositoryId));
        expect(response.status).toBe(200);
        body = response.body;
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    const count = async (sql: string, parameters: unknown[]) => Number((await schema.pool.query(sql, parameters)).rows[0].n);

    describe('snapshot summary', () => {
        it('identifies the snapshot and the latest run', () => {
            expect(body.snapshot).toMatchObject({ runId: fixture.analysisRunId, treeTruncated: false });
            expect(body.complete).toBe(true);
            expect(body.latestRun).toMatchObject({ status: 'succeeded', isSnapshot: true, errorSummary: null });
        });

        it('counts files by status, with every status and skip reason present', () => {
            expect(body.files).toEqual({
                inTree: 16,
                stored: 16,
                leftoverFromEarlierTree: 0,
                byStatus: {
                    analyzed: 6,
                    skipped: 5,
                    timed_out: 1,
                    failed: 1,
                    binary: 1,
                    empty: 1,
                    oversized: 1,
                    unanalyzed: 0,
                    not_in_snapshot: 0,
                },
                skippedByReason: { unsupported_language: 2, generated_path: 1, empty: 1, minified: 1 },
            });
        });

        it('distributes files by extension-based language, keeping "not recognized" separate and last', async () => {
            expect(body.languages.totalFiles).toBe(16);
            expect(body.languages.analyzedFiles).toBe(6);
            const entries = body.languages.entries as { language: string | null; files: number; analyzedFiles: number; symbols: number }[];
            expect(entries.map((entry) => [entry.language, entry.files, entry.analyzedFiles])).toEqual([
                ['typescript', 9, 4],
                ['javascript', 3, 1],
                ['tsx', 1, 1],
                [null, 3, 0],
            ]);
            expect(entries.reduce((sum, entry) => sum + entry.files, 0)).toBe(body.files.stored);
            expect(entries.reduce((sum, entry) => sum + entry.symbols, 0)).toBe(body.symbols.total);
            const tsx = await count(
                `SELECT count(*) AS n FROM symbols s JOIN repository_files rf ON rf.id = s.repository_file_id
                 WHERE s.analysis_run_id = $1 AND rf.language = 'tsx'`,
                [fixture.analysisRunId]
            );
            expect(entries.find((entry) => entry.language === 'tsx')!.symbols).toBe(tsx);
        });

        it('counts symbols by kind, matching the stored rows and per-file counts', async () => {
            const rows = await schema.pool.query(
                'SELECT kind::text, count(*)::int AS n FROM symbols WHERE analysis_run_id = $1 GROUP BY kind',
                [fixture.analysisRunId]
            );
            const expected = Object.fromEntries(
                ['function', 'class', 'interface', 'type', 'variable', 'method', 'enum', 'module', 'unknown'].map((kind) => [
                    kind,
                    rows.rows.find((row) => row.kind === kind)?.n ?? 0,
                ])
            );
            expect(body.symbols.byKind).toEqual(expected);
            expect(body.symbols.byKind).toMatchObject({ class: 1, method: 1, type: 1 });
            expect(body.symbols.total).toBe(
                await count('SELECT sum(symbol_count) AS n FROM file_analyses WHERE analysis_run_id = $1', [fixture.analysisRunId])
            );

            const top = body.symbols.topFiles;
            expect(top.files[0]).toEqual({ path: 'src/many.ts', language: 'typescript', symbols: 4 });
            expect(top.total).toBe(top.files.length);
            expect(top.complete).toBe(true);
        });

        it('reports analysis health from the snapshot, with failure messages as data', () => {
            expect(body.health).toMatchObject({
                treeTruncated: false,
                leftoverFromEarlierTree: 0,
                failed: 1,
                timedOut: 1,
                unanalyzed: 0,
                notInSnapshot: 0,
                syntaxErrors: 1,
                symbolLimitHit: 1,
            });
            expect(body.health.failedFiles).toEqual({
                total: 2,
                complete: true,
                files: [
                    { path: 'src/crash.ts', status: 'failed', error: expect.stringContaining('parser crashed <script>') },
                    { path: 'src/slow.ts', status: 'timed_out', error: null },
                ],
            });
            expect(body.limits).toEqual({ topFiles: 10, failedFiles: 20 });
        });
    });

    describe('dependency summary', () => {
        it('reports edges and import statements by resolution as separate units', () => {
            // index -> util, util -> index, view -> util (type only), legacy -> util
            expect(body.dependencies.edges).toEqual({ total: 4, typeOnly: 1 });
            // Statements: 4 resolved, 1 unresolved ('./missing'), 3 external (react twice, node:fs).
            expect(body.dependencies.references).toEqual({
                resolved: 4,
                unresolved: 1,
                external: 3,
                typeOnly: 1,
                selfReferences: 0,
                externalSpecifiers: 2,
            });
            expect(body.health.unresolvedReferences).toBe(1);
        });

        it('ranks the most-imported and most-importing files', () => {
            expect(body.dependencies.topIncoming).toEqual({
                total: 2,
                complete: true,
                files: [
                    { path: 'src/util.ts', count: 3 },
                    { path: 'src/index.ts', count: 1 },
                ],
            });
            expect(body.dependencies.topOutgoing.files).toEqual([
                { path: 'lib/legacy.js', count: 1 },
                { path: 'src/index.ts', count: 1 },
                { path: 'src/util.ts', count: 1 },
                { path: 'src/view.tsx', count: 1 },
            ]);
        });

        it('summarizes cycles with the Phase 3 algorithm', () => {
            expect(body.dependencies.cycles).toEqual({
                computed: true,
                edgeBudget: 50_000,
                count: 1,
                largest: 2,
                typeOnlyDependent: 0,
                filesInCycles: 2,
            });
        });

        it('caps rankings at 10 and says how many files there were', async () => {
            const files: Record<string, string> = { 'target.ts': 'export const t = 1;\n' };
            for (let index = 0; index < 12; index++) {
                files[`importer${String(index).padStart(2, '0')}.ts`] = "import { t } from './target';\nexport const x = t;\n";
            }
            const repo = await ingestFixture(files);
            const response = await request(owner).get(api(repo.repositoryId));
            expect(response.body.dependencies.topOutgoing).toMatchObject({ total: 12, complete: false });
            expect(response.body.dependencies.topOutgoing.files).toHaveLength(10);
            expect(response.body.dependencies.topIncoming.files).toEqual([{ path: 'target.ts', count: 12 }]);
        });

        it('reports confirmed zeros for a repository without imports', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const a = 1;\n', 'README.md': '# a\n' });
            const response = await request(owner).get(api(repo.repositoryId));
            expect(response.body.dependencies).toMatchObject({
                edges: { total: 0, typeOnly: 0 },
                references: { resolved: 0, unresolved: 0, external: 0 },
                topIncoming: { total: 0, complete: true, files: [] },
                cycles: { computed: true, count: 0, largest: 0 },
            });
        });
    });

    describe('snapshots', () => {
        it('counts files kept from an earlier tree when GitHub truncates the tree', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n', 'c.md': '# c\n' });
            github.hidden.add(`${repo.repo}:b.ts`);
            github.hidden.add(`${repo.repo}:c.md`);
            await reingest(repo.repo);

            const response = await request(owner).get(api(repo.repositoryId));
            expect(response.body.complete).toBe(false);
            expect(response.body.snapshot.treeTruncated).toBe(true);
            expect(response.body.files).toMatchObject({ inTree: 1, stored: 3, leftoverFromEarlierTree: 2 });
            // b.ts has no content in this run; c.md was skipped and kept no chunks either.
            expect(response.body.files.byStatus).toMatchObject({ analyzed: 1, not_in_snapshot: 2 });
            expect(response.body.health).toMatchObject({ treeTruncated: true, leftoverFromEarlierTree: 2, notInSnapshot: 2 });
        });

        it('keeps serving the last successful snapshot while a newer run is running or after it failed', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const a = 1;\n' });

            await schema.pool.query(
                `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at)
                 VALUES ($1, 'running', 'v', 'running', now())`,
                [repo.repositoryId]
            );
            const running = await request(owner).get(api(repo.repositoryId));
            expect(running.body.snapshot.runId).toBe(repo.analysisRunId);
            expect(running.body.latestRun).toMatchObject({ status: 'running', isSnapshot: false, completedAt: null });
            expect(running.body.files.byStatus.analyzed).toBe(1);

            await schema.pool.query(
                `UPDATE analysis_runs SET status = 'failed', completed_at = now(), error_summary = 'GitHub rate limit'
                 WHERE repository_id = $1 AND status = 'running'`,
                [repo.repositoryId]
            );
            const failed = await request(owner).get(api(repo.repositoryId));
            expect(failed.body.snapshot.runId).toBe(repo.analysisRunId);
            expect(failed.body.latestRun).toMatchObject({ status: 'failed', isSnapshot: false, errorSummary: 'GitHub rate limit' });
            expect(failed.body.files).toMatchObject({ inTree: 1, stored: 1 });
        });

        it('keeps every metric on one snapshot even if ingestion commits in the middle of the read', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const a = 1;\n' });
            repo.files.set('b.ts', 'export const b = 2;\nexport function f() {}\n');

            const observed = await withReadSnapshot(schema.pool, async (client) => {
                const context = await resolveExplorerContext(client, repo.repositoryId, ownerId);
                const committed = await reingest(repo.repo);
                return { context, committed, raw: await loadArchitectureSummary(client, context) };
            });
            const summary = buildArchitectureSummary(observed.raw, observed.context);

            expect(observed.committed.analysisRunId).not.toBe(observed.context.snapshot.runId);
            expect(summary.files).toMatchObject({ inTree: 1, stored: 1 });
            expect(summary.symbols.total).toBe(1);
            expect(summary.latestRun).toMatchObject({ isSnapshot: true });

            const fresh = await request(owner).get(api(repo.repositoryId));
            expect(fresh.body.snapshot.runId).toBe(observed.committed.analysisRunId);
            expect(fresh.body.files).toMatchObject({ inTree: 2, stored: 2 });
            expect(fresh.body.symbols.total).toBe(3);
        });

        it('reports "files in tree" as unknown, not zero, for a run without that statistic', async () => {
            const repo = await ingestFixture({ 'a.ts': 'export const a = 1;\n' });
            await schema.pool.query(`UPDATE analysis_runs SET stats = stats - 'totalFiles' WHERE id = $1`, [repo.analysisRunId]);
            const response = await request(owner).get(api(repo.repositoryId));
            expect(response.body.files).toMatchObject({ inTree: null, stored: 1, leftoverFromEarlierTree: null });
        });

        it('returns not_analyzed when no run has succeeded', async () => {
            const repository = await schema.pool.query(
                `INSERT INTO repositories (owner_user_id, github_repository_id, full_name, default_branch, visibility, html_url)
                 VALUES ($1, 99997, 'codeatlas/never', 'main', 'public', 'https://github.com/codeatlas/never') RETURNING id`,
                [ownerId]
            );
            await schema.pool.query(
                `INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status, started_at, completed_at, error_summary)
                 VALUES ($1, 'c', 'v', 'failed', now(), now(), 'boom')`,
                [repository.rows[0].id]
            );
            const response = await request(owner).get(api(repository.rows[0].id));
            expect(response.status).toBe(404);
            expect(response.body.error).toMatchObject({ code: 'not_analyzed', details: { latestRunStatus: 'failed' } });
        });
    });

    describe('ownership', () => {
        it("hides another user's repository and rejects malformed ids and anonymous requests", async () => {
            const stranger = await request(appAs(STRANGER)).get(api(fixture.repositoryId));
            expect(stranger.status).toBe(404);
            expect(stranger.body.error.code).toBe('repository_not_found');
            expect((await request(owner).get(api('not-a-uuid'))).status).toBe(404);
            expect((await request(appAs(null)).get(api(fixture.repositoryId))).status).toBe(401);
        });
    });
});
