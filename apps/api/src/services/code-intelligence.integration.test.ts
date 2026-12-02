
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSourceAnalyzer, type AnalysisResult, type SourceAnalyzer } from '../analysis/index.js';
import {
    createTestSchema,
    TEST_DATABASE_URL,
    type TestSchema,
} from '../test-support/database.js';
import {
    getLatestSucceededRun,
    listDependencyEdges,
    listFileAnalyses,
    listModuleReferences,
    listSymbols,
} from './code-intelligence-queries.js';

/**
 * In-memory GitHub: each test owns a fixture repository whose files can be
 * edited between ingestions. Blob SHAs are content hashes, like git's.
 */
const github = vi.hoisted(() => ({
    repositories: new Map<string, Map<string, string | { size: number }>>(),
    downloads: [] as string[],
    commit: 0,
    /** Paths left out of the tree, which is then reported as truncated. */
    hiddenPaths: new Set<string>(),
    /** Paths whose blob download fails, simulating a network error. */
    failingDownloads: new Set<string>(),
}));

vi.mock('./github.js', () => {
    const blobSha = (content: string) => createHash('sha1').update(content).digest('hex');
    const files = (repo: string) => {
        const repository = github.repositories.get(repo);
        if (!repository) {
            throw new Error(`Unknown fixture repository ${repo}`);
        }
        return repository;
    };

    return {
        getPublicRepository: async (owner: string, repo: string) => ({
            githubRepositoryId: [...github.repositories.keys()].indexOf(repo) + 1_000,
            owner,
            name: repo,
            fullName: `${owner}/${repo}`,
            description: 'fixture',
            defaultBranch: 'main',
            visibility: 'public',
            htmlUrl: `https://github.com/${owner}/${repo}`,
        }),
        getRepositoryFileTree: async (_owner: string, repo: string) => {
            const entries = [...files(repo)].filter(([path]) => !github.hiddenPaths.has(path));

            return {
                files: entries.map(([path, content]) =>
                    typeof content === 'string'
                        ? { path, sha: blobSha(content), size: Buffer.byteLength(content) }
                        : { path, sha: blobSha(`oversized:${path}`), size: content.size }
                ),
                truncated: entries.length < files(repo).size,
                commitSha: `commit-${++github.commit}`,
            };
        },
        getGitHubBlobContent: async (_owner: string, repo: string, sha: string) => {
            for (const [path, content] of files(repo)) {
                if (typeof content === 'string' && blobSha(content) === sha) {
                    if (github.failingDownloads.has(path)) {
                        throw new Error(`simulated network failure downloading ${path}`);
                    }
                    github.downloads.push(path);
                    return Buffer.from(content, 'utf8');
                }
            }
            throw new Error(`Unknown blob ${sha}`);
        },
    };
});

const { ingestRepository } = await import('./repository-ingestion.js');

const FIXTURE: Record<string, string> = {
    'src/index.ts': [
        "import { greet } from './greeter';",
        "import { helper } from './lib';",
        "import type { Config } from './types.js';",
        "import React from 'react';",
        "import missing from './missing';",
        '',
        'export { greet };',
        '',
        'export function main(config: Config): string {',
        '    return greet(helper(config.name));',
        '}',
        '',
    ].join('\n'),
    'src/greeter.ts': [
        "import { helper } from './lib/index';",
        '',
        'export function greet(name: string): string {',
        '    return `Hello ${helper(name)}`;',
        '}',
        '',
        'export class Greeter {',
        '    greet(): string {',
        "        return 'hi';",
        '    }',
        '}',
        '',
    ].join('\n'),
    'src/lib/index.ts': [
        "export * from './a';",
        '',
        'export function helper(value: string): string {',
        '    return value.trim();',
        '}',
        '',
    ].join('\n'),
    'src/lib/a.ts': "import { b } from './b';\n\nexport const a = (): string => b();\n",
    'src/lib/b.ts': "import { a } from './a';\n\nexport function b(): string {\n    return String(a);\n}\n",
    'src/types.ts': 'export interface Config {\n    name: string;\n}\n',
    'src/legacy.js': [
        "const path = require('path');",
        "const greeter = require('./greeter');",
        '',
        'module.exports = {',
        '    run() {',
        '        return path.join(greeter.name);',
        '    },',
        '};',
        '',
    ].join('\n'),
    'src/self.ts': "import './self';\nexport const value = 1;\n",
    'src/broken.ts': 'export function ok(): void {}\n\nexport class {{{\n',
    'README.md': '# Fixture repository\n',
};

const EXPECTED_EDGES = [
    ['src/greeter.ts', 'src/lib/index.ts'],
    ['src/index.ts', 'src/greeter.ts'],
    ['src/index.ts', 'src/lib/index.ts'],
    ['src/index.ts', 'src/types.ts'],
    ['src/legacy.js', 'src/greeter.ts'],
    ['src/lib/a.ts', 'src/lib/b.ts'],
    ['src/lib/b.ts', 'src/lib/a.ts'],
    ['src/lib/index.ts', 'src/lib/a.ts'],
];

let schema: TestSchema;
let ownerUserId: string;
let repositoryCounter = 0;

function createFixtureRepository(files: Record<string, string | { size: number }> = FIXTURE) {
    const repo = `fixture-${++repositoryCounter}`;
    github.repositories.set(repo, new Map(Object.entries(files)));
    return {
        repo,
        files: github.repositories.get(repo)!,
        ingest: (options: Parameters<typeof ingestRepository>[2] = {}) =>
            ingestRepository(schema.pool, { ownerUserId, owner: 'codeatlas', repo }, options),
    };
}

async function count(sql: string, parameters: unknown[] = []) {
    const result = await schema.pool.query(sql, parameters);
    return Number(result.rows[0].n);
}

describe.skipIf(!TEST_DATABASE_URL)('code intelligence pipeline (PostgreSQL)', () => {
    beforeAll(async () => {
        schema = await createTestSchema();
        const user = await schema.pool.query(
            "INSERT INTO users (email) VALUES ('pipeline@example.test') RETURNING id"
        );
        ownerUserId = user.rows[0].id;
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    beforeEach(() => {
        github.downloads.length = 0;
        github.hiddenPaths.clear();
        github.failingDownloads.clear();
    });

    it('persists symbols, module references, file outcomes, and resolved dependency edges', async () => {
        const fixture = createFixtureRepository();
        const result = await fixture.ingest();

        const run = await getLatestSucceededRun(schema.pool, result.repositoryId);
        expect(run?.id).toBe(result.analysisRunId);
        expect(run?.analyzerVersion).toBe(result.analysis.analyzerVersion);

        expect(result.analysis).toMatchObject({
            reusedPreviousAnalysis: true,
            filesAnalyzed: 9,
            filesSkippedByAnalyzer: 1,
            filesTimedOut: 0,
            filesFailed: 0,
            duplicateSymbolsDropped: 0,
            dependencies: {
                referencesConsidered: 12,
                resolved: 9,
                unresolved: 1,
                external: 2,
                selfReferences: 1,
                edgesCreated: 8,
            },
        });

        const symbols = await listSymbols(schema.pool, result.analysisRunId);

        expect(symbols.filter((symbol) => symbol.path === 'src/greeter.ts')).toEqual([
            {
                path: 'src/greeter.ts',
                name: 'greet',
                qualifiedName: 'greet',
                kind: 'function',
                startLine: 3,
                endLine: 5,
                startColumn: 7,
                endColumn: 1,
                signature: 'function greet(name: string): string',
                exportType: 'named',
                modifiers: [],
            },
            expect.objectContaining({ qualifiedName: 'Greeter', kind: 'class', startLine: 7, endLine: 11 }),
            expect.objectContaining({
                qualifiedName: 'Greeter.greet',
                name: 'greet',
                kind: 'method',
                startLine: 8,
                endLine: 10,
                exportType: 'none',
            }),
        ]);
        expect(symbols).toContainEqual(
            expect.objectContaining({
                path: 'src/lib/a.ts',
                qualifiedName: 'a',
                kind: 'function',
                modifiers: ['const'],
                signature: 'const a = (): string =>',
            })
        );
        expect(symbols).toContainEqual(
            expect.objectContaining({
                path: 'src/legacy.js',
                qualifiedName: 'run',
                kind: 'function',
                exportType: 'named',
                modifiers: ['commonjs'],
            })
        );

        const references = await listModuleReferences(schema.pool, result.analysisRunId);
        const indexReferences = references.filter((reference) => reference.path === 'src/index.ts');

        expect(
            indexReferences.map((reference) => [
                reference.kind,
                reference.specifier,
                reference.isTypeOnly,
                reference.resolution,
                reference.resolvedPath,
                reference.startLine,
            ])
        ).toEqual([
            ['import', './greeter', false, 'resolved', 'src/greeter.ts', 1],
            ['import', './lib', false, 'resolved', 'src/lib/index.ts', 2],
            ['import', './types.js', true, 'resolved', 'src/types.ts', 3],
            ['import', 'react', false, 'external', null, 4],
            ['import', './missing', false, 'unresolved', null, 5],
            ['export', null, false, null, null, 7],
        ]);
        expect(references).toContainEqual(
            expect.objectContaining({ path: 'src/legacy.js', kind: 'require', specifier: 'path', resolution: 'external' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ path: 'src/self.ts', resolution: 'resolved', resolvedPath: 'src/self.ts' })
        );

        const edges = await listDependencyEdges(schema.pool, result.analysisRunId);

        expect(edges.map((edge) => [edge.sourcePath, edge.targetPath])).toEqual(EXPECTED_EDGES);
        expect(edges.every((edge) => edge.kind === 'imports')).toBe(true);
        expect(edges.find((edge) => edge.targetPath === 'src/types.ts')?.metadata).toEqual({
            referenceKinds: ['import'],
            specifiers: ['./types.js'],
            lines: [3],
            referenceCount: 1,
            typeOnly: true,
        });
        expect(
            edges.find((edge) => edge.sourcePath === 'src/lib/index.ts' && edge.targetPath === 'src/lib/a.ts')
                ?.metadata
        ).toMatchObject({
            referenceKinds: ['export_all'],
            typeOnly: false,
        });

        const outcomes = await listFileAnalyses(schema.pool, result.analysisRunId);

        expect(outcomes.find((outcome) => outcome.path === 'README.md')).toMatchObject({
            status: 'skipped',
            skipReason: 'unsupported_language',
            language: null,
        });
        expect(outcomes.find((outcome) => outcome.path === 'src/broken.ts')).toMatchObject({
            status: 'analyzed',
            language: 'typescript',
            diagnostics: expect.objectContaining({ hasSyntaxErrors: true }),
        });
        expect(outcomes.find((outcome) => outcome.path === 'src/greeter.ts')).toMatchObject({
            symbolCount: 3,
            moduleReferenceCount: 1,
        });

        const languages = await schema.pool.query(
            'SELECT path, language FROM repository_files WHERE repository_id = $1 ORDER BY path',
            [result.repositoryId]
        );
        expect(languages.rows).toContainEqual({ path: 'src/legacy.js', language: 'javascript' });
        expect(languages.rows).toContainEqual({ path: 'README.md', language: null });
    });

    it('re-ingesting an unchanged repository copies the analysis without duplicates or downloads', async () => {
        const fixture = createFixtureRepository();
        const first = await fixture.ingest();
        github.downloads.length = 0;

        const second = await fixture.ingest();

        expect(second.analysisRunId).not.toBe(first.analysisRunId);
        expect(github.downloads).toEqual([]);
        expect(second.analysis.filesAnalyzed).toBe(0);

        const firstSymbols = await listSymbols(schema.pool, first.analysisRunId);
        const secondSymbols = await listSymbols(schema.pool, second.analysisRunId);
        expect(secondSymbols).toEqual(firstSymbols);

        const firstReferences = await listModuleReferences(schema.pool, first.analysisRunId);
        expect(await listModuleReferences(schema.pool, second.analysisRunId)).toEqual(firstReferences);
        expect(await listFileAnalyses(schema.pool, second.analysisRunId)).toEqual(
            await listFileAnalyses(schema.pool, first.analysisRunId)
        );

        const edges = await listDependencyEdges(schema.pool, second.analysisRunId);
        expect(edges.map((edge) => [edge.sourcePath, edge.targetPath])).toEqual(EXPECTED_EDGES);

        // The earlier run is an untouched snapshot.
        expect(await listSymbols(schema.pool, first.analysisRunId)).toEqual(firstSymbols);
    });

    it('persists files and chunks exactly across write-batch boundaries, then copies them forward', async () => {
        // 620 files (> one 500-file upsert batch) of 210 lines each: 3 chunks
        // per file, 1,860 chunks (> one 1,000-row chunk batch).
        const files: Record<string, string> = {};
        for (let index = 0; index < 620; index++) {
            const lines = Array.from({ length: 210 }, (_, line) => `export const v${index}_${line} = ${line};`);
            files[`pkg/f${String(index).padStart(3, '0')}.ts`] = `${lines.join('\n')}\n`;
        }
        const fixture = createFixtureRepository(files);
        const first = await fixture.ingest();
        expect(first.chunksCreated).toBe(1_860);

        const rebuilt = async (runId: string) => {
            const result = await schema.pool.query<{ path: string; content: string; chunks: number }>(
                `
                SELECT f.path, string_agg(c.content, E'\n' ORDER BY c.chunk_index) AS content, count(*)::int AS chunks
                FROM code_chunks c JOIN repository_files f ON f.id = c.repository_file_id
                WHERE c.analysis_run_id = $1
                GROUP BY f.path ORDER BY f.path
                `,
                [runId]
            );
            return result.rows;
        };

        const firstRows = await rebuilt(first.analysisRunId);
        expect(firstRows).toHaveLength(620);
        for (const row of firstRows) {
            expect(row.chunks, row.path).toBe(3);
            expect(row.content, row.path).toBe(files[row.path]);
        }

        // Change one file; the other 619 are copied forward in one statement.
        fixture.files.set('pkg/f000.ts', 'export const changed = true;\n');
        const second = await fixture.ingest();
        expect(second.filesProcessed).toBe(1);
        expect(second.filesSkipped).toBe(619);

        const secondRows = await rebuilt(second.analysisRunId);
        expect(secondRows).toHaveLength(620);
        expect(secondRows[0]).toEqual({ path: 'pkg/f000.ts', content: 'export const changed = true;\n', chunks: 1 });
        expect(secondRows.slice(1)).toEqual(firstRows.slice(1));
    }, 60_000);

    it('replaces the symbols of a changed file and keeps the previous run intact', async () => {
        const fixture = createFixtureRepository();
        const first = await fixture.ingest();
        github.downloads.length = 0;

        fixture.files.set(
            'src/greeter.ts',
            'export function salute(name: string): string {\n    return name;\n}\n'
        );
        const second = await fixture.ingest();

        expect(github.downloads).toEqual(['src/greeter.ts']);

        const greeterSymbols = (await listSymbols(schema.pool, second.analysisRunId))
            .filter((symbol) => symbol.path === 'src/greeter.ts')
            .map((symbol) => symbol.qualifiedName);
        expect(greeterSymbols).toEqual(['salute']);

        const previousGreeterSymbols = (await listSymbols(schema.pool, first.analysisRunId))
            .filter((symbol) => symbol.path === 'src/greeter.ts')
            .map((symbol) => symbol.qualifiedName);
        expect(previousGreeterSymbols).toEqual(['greet', 'Greeter', 'Greeter.greet']);

        // greeter.ts no longer imports ./lib/index.
        const edges = await listDependencyEdges(schema.pool, second.analysisRunId);
        expect(edges.map((edge) => [edge.sourcePath, edge.targetPath])).not.toContainEqual([
            'src/greeter.ts',
            'src/lib/index.ts',
        ]);
    });

    it('removes a deleted file and every dependency record that targeted it', async () => {
        const fixture = createFixtureRepository();
        const first = await fixture.ingest();
        const deletedFileId = (
            await schema.pool.query(
                "SELECT id FROM repository_files WHERE repository_id = $1 AND path = 'src/lib/b.ts'",
                [first.repositoryId]
            )
        ).rows[0].id;

        fixture.files.delete('src/lib/b.ts');
        const second = await fixture.ingest();

        expect(await count('SELECT count(*) AS n FROM repository_files WHERE id = $1', [deletedFileId])).toBe(0);
        expect(
            await count(
                'SELECT count(*) AS n FROM dependency_edges WHERE source_file_id = $1 OR target_file_id = $1',
                [deletedFileId]
            )
        ).toBe(0);
        expect(
            await count('SELECT count(*) AS n FROM module_references WHERE resolved_file_id = $1', [deletedFileId])
        ).toBe(0);

        const aReference = (await listModuleReferences(schema.pool, second.analysisRunId)).find(
            (reference) => reference.path === 'src/lib/a.ts'
        );
        expect(aReference).toMatchObject({ specifier: './b', resolution: 'unresolved', resolvedPath: null });

        const edges = await listDependencyEdges(schema.pool, second.analysisRunId);
        expect(edges.map((edge) => [edge.sourcePath, edge.targetPath])).toEqual(
            EXPECTED_EDGES.filter(([source, target]) => source !== 'src/lib/b.ts' && target !== 'src/lib/b.ts')
        );
    });

    it('records a single file failure without affecting the other files', async () => {
        const fixture = createFixtureRepository();
        const realAnalyzer = createSourceAnalyzer();
        const analyzer: SourceAnalyzer = {
            version: realAnalyzer.version,
            detectLanguage: realAnalyzer.detectLanguage,
            dispose: () => realAnalyzer.dispose(),
            analyze: async (input) => {
                if (input.path === 'src/greeter.ts') {
                    throw new Error('simulated parser crash');
                }
                if (input.path === 'src/types.ts') {
                    return { status: 'timed_out', language: 'typescript', parseMs: 2_500 };
                }
                return realAnalyzer.analyze(input);
            },
        };

        try {
            const result = await fixture.ingest({ analyzer });

            expect(result.analysis).toMatchObject({ filesFailed: 1, filesTimedOut: 1, filesAnalyzed: 7 });

            const outcomes = await listFileAnalyses(schema.pool, result.analysisRunId);
            expect(outcomes.find((outcome) => outcome.path === 'src/greeter.ts')).toMatchObject({
                status: 'failed',
                language: 'typescript',
                errorMessage: 'simulated parser crash',
                symbolCount: 0,
            });
            expect(outcomes.find((outcome) => outcome.path === 'src/types.ts')).toMatchObject({
                status: 'timed_out',
                diagnostics: { parseMs: 2_500 },
            });

            const symbols = await listSymbols(schema.pool, result.analysisRunId);
            expect(symbols.some((symbol) => symbol.path === 'src/greeter.ts')).toBe(false);
            expect(symbols.map((symbol) => symbol.qualifiedName)).toContain('main');

            // The failed file still exists, so imports of it still resolve.
            const edges = await listDependencyEdges(schema.pool, result.analysisRunId);
            expect(edges.map((edge) => [edge.sourcePath, edge.targetPath])).toContainEqual([
                'src/index.ts',
                'src/greeter.ts',
            ]);
        } finally {
            realAnalyzer.dispose();
        }
    });

    it('rolls back a run whose database writes fail and keeps the previous results', async () => {
        const fixture = createFixtureRepository();
        const first = await fixture.ingest();
        const firstSymbols = await listSymbols(schema.pool, first.analysisRunId);
        const firstEdges = await listDependencyEdges(schema.pool, first.analysisRunId);

        await schema.pool.query(`
            CREATE FUNCTION fail_edge_writes() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                RAISE EXCEPTION 'simulated dependency edge write failure';
            END $$;
            CREATE TRIGGER fail_edge_writes BEFORE INSERT ON dependency_edges
                FOR EACH STATEMENT EXECUTE FUNCTION fail_edge_writes();
        `);

        try {
            fixture.files.set('src/types.ts', 'export interface Config {\n    name: string;\n    id: number;\n}\n');

            await expect(fixture.ingest()).rejects.toThrow('simulated dependency edge write failure');
        } finally {
            await schema.pool.query(
                'DROP TRIGGER fail_edge_writes ON dependency_edges; DROP FUNCTION fail_edge_writes();'
            );
        }

        const failedRun = await schema.pool.query(
            `SELECT id, status, error_summary FROM analysis_runs
             WHERE repository_id = $1 ORDER BY created_at DESC LIMIT 1`,
            [first.repositoryId]
        );
        expect(failedRun.rows[0]).toMatchObject({
            status: 'failed',
            error_summary: 'simulated dependency edge write failure',
        });

        const failedRunId = failedRun.rows[0].id;
        for (const table of ['symbols', 'module_references', 'file_analyses', 'code_chunks', 'dependency_edges']) {
            expect(
                await count(`SELECT count(*) AS n FROM ${table} WHERE analysis_run_id = $1`, [failedRunId]),
                table
            ).toBe(0);
        }

        // The changed file's metadata rolled back with everything else.
        const typesBlob = await schema.pool.query(
            "SELECT blob_sha FROM repository_files WHERE repository_id = $1 AND path = 'src/types.ts'",
            [first.repositoryId]
        );
        expect(typesBlob.rows[0].blob_sha).toBe(createHash('sha1').update(FIXTURE['src/types.ts']!).digest('hex'));

        const latest = await getLatestSucceededRun(schema.pool, first.repositoryId);
        expect(latest?.id).toBe(first.analysisRunId);
        expect(await listSymbols(schema.pool, first.analysisRunId)).toEqual(firstSymbols);
        expect(await listDependencyEdges(schema.pool, first.analysisRunId)).toEqual(firstEdges);

        // Without the fault, the same change ingests successfully.
        const retried = await fixture.ingest();
        expect(github.downloads).toContain('src/types.ts');
        expect((await getLatestSucceededRun(schema.pool, first.repositoryId))?.id).toBe(retried.analysisRunId);
    });

    it('re-analyzes every file when the previous run used another analyzer version', async () => {
        const fixture = createFixtureRepository();
        const first = await fixture.ingest();
        await schema.pool.query("UPDATE analysis_runs SET analyzer_version = 'codeatlas-v1' WHERE id = $1", [
            first.analysisRunId,
        ]);
        github.downloads.length = 0;

        const second = await fixture.ingest();

        expect(second.analysis.reusedPreviousAnalysis).toBe(false);
        expect([...github.downloads].sort()).toEqual(Object.keys(FIXTURE).sort());
        expect(second.chunksCreated).toBe(first.chunksCreated);
        expect(await listSymbols(schema.pool, second.analysisRunId)).toEqual(
            await listSymbols(schema.pool, first.analysisRunId)
        );
        expect(await count('SELECT count(*) AS n FROM code_chunks WHERE analysis_run_id = $1', [second.analysisRunId]))
            .toBe(await count('SELECT count(*) AS n FROM code_chunks WHERE analysis_run_id = $1', [first.analysisRunId]));
    });

    it('does not analyze oversized or binary files', async () => {
        const fixture = createFixtureRepository({
            'src/index.ts': 'export const ok = true;\n',
            'src/huge.ts': { size: 2_000_000 },
            'assets/logo.bin': '\u0000\u0001binary',
        });
        const result = await fixture.ingest();

        expect(result.oversizedFiles).toBe(1);
        expect(result.binaryFiles).toBe(1);
        expect((await listFileAnalyses(schema.pool, result.analysisRunId)).map((outcome) => outcome.path)).toEqual([
            'src/index.ts',
        ]);
    });

    describe('selective retries and snapshot reuse', () => {
        type Override = (input: { path: string; content: string }) => Promise<AnalysisResult>;

        /** The real analyzer, with an optional version and per-path outcomes overridden. */
        function wrapAnalyzer(
            real: SourceAnalyzer,
            options: { version?: string; overrides?: Record<string, Override> } = {}
        ): SourceAnalyzer {
            return {
                version: options.version ?? real.version,
                detectLanguage: real.detectLanguage,
                dispose: () => undefined,
                analyze: (input) => options.overrides?.[input.path]?.(input) ?? real.analyze(input),
            };
        }

        const outcomeFor = async (runId: string, path: string) =>
            (await listFileAnalyses(schema.pool, runId)).find((outcome) => outcome.path === path);

        const chunkCount = (runId: string) =>
            count('SELECT count(*) AS n FROM code_chunks WHERE analysis_run_id = $1', [runId]);

        it.each([
            [
                'failed',
                (async () => {
                    throw new Error('transient parser crash');
                }) as Override,
            ],
            [
                'timed_out',
                (async () => ({ status: 'timed_out', language: 'typescript', parseMs: 2_500 })) as Override,
            ],
        ])('retries a file whose previous outcome was %s', async (status, override) => {
            const real = createSourceAnalyzer();
            const fixture = createFixtureRepository();

            try {
                const first = await fixture.ingest({
                    analyzer: wrapAnalyzer(real, { overrides: { 'src/greeter.ts': override } }),
                });
                expect((await outcomeFor(first.analysisRunId, 'src/greeter.ts'))?.status).toBe(status);
                github.downloads.length = 0;

                const second = await fixture.ingest({ analyzer: real });

                expect(github.downloads).toEqual(['src/greeter.ts']);
                expect(second.analysis).toMatchObject({
                    reusedPreviousAnalysis: true,
                    filesRetried: 1,
                    filesMissingFromSnapshot: 0,
                    filesAnalyzed: 1,
                    filesFailed: 0,
                    filesTimedOut: 0,
                });
                expect(await outcomeFor(second.analysisRunId, 'src/greeter.ts')).toMatchObject({
                    status: 'analyzed',
                    symbolCount: 3,
                });

                // Every other file is copied from the same previous snapshot.
                const others = async (runId: string) =>
                    (await listSymbols(schema.pool, runId)).filter((symbol) => symbol.path !== 'src/greeter.ts');
                expect(await others(second.analysisRunId)).toEqual(await others(first.analysisRunId));
                expect(await chunkCount(second.analysisRunId)).toBe(await chunkCount(first.analysisRunId));

                // Once it succeeds, the file is reused like any other.
                github.downloads.length = 0;
                const third = await fixture.ingest({ analyzer: real });
                expect(github.downloads).toEqual([]);
                expect(third.analysis).toMatchObject({ filesRetried: 0, filesMissingFromSnapshot: 0 });
            } finally {
                real.dispose();
            }
        });

        it('re-analyzes an unchanged file missing from the previous snapshot', async () => {
            const fixture = createFixtureRepository();
            await fixture.ingest();

            // A truncated tree leaves src/types.ts in place but out of the snapshot.
            github.hiddenPaths.add('src/types.ts');
            const truncated = await fixture.ingest();
            expect(truncated.treeTruncated).toBe(true);
            expect(await outcomeFor(truncated.analysisRunId, 'src/types.ts')).toBeUndefined();

            github.hiddenPaths.clear();
            github.downloads.length = 0;
            const complete = await fixture.ingest();

            expect(github.downloads).toEqual(['src/types.ts']);
            expect(complete.analysis).toMatchObject({ filesMissingFromSnapshot: 1, filesRetried: 0 });
            expect((await outcomeFor(complete.analysisRunId, 'src/types.ts'))?.status).toBe('analyzed');
            expect(
                (await listSymbols(schema.pool, complete.analysisRunId)).map((symbol) => symbol.qualifiedName)
            ).toContain('Config');
        });

        it('reuses unchanged binary and empty files that have no analysis outcome', async () => {
            const fixture = createFixtureRepository({
                'src/index.ts': 'export const ok = true;\n',
                'src/empty.ts': '',
                'assets/logo.bin': '\u0000\u0001binary',
            });
            const first = await fixture.ingest();
            expect((await listFileAnalyses(schema.pool, first.analysisRunId)).map((outcome) => outcome.path)).toEqual([
                'src/index.ts',
            ]);
            github.downloads.length = 0;

            const second = await fixture.ingest();

            expect(github.downloads).toEqual([]);
            expect(second.filesSkipped).toBe(3);
            expect(second.analysis).toMatchObject({ filesRetried: 0, filesMissingFromSnapshot: 0 });
        });

        it('resolves a previously unresolved import of an unchanged file when its target appears', async () => {
            const fixture = createFixtureRepository({
                'src/index.ts': "import { later } from './later';\n\nexport const value = later;\n",
                'src/other.ts': 'export const other = 1;\n',
            });
            const first = await fixture.ingest();
            expect((await listModuleReferences(schema.pool, first.analysisRunId))[0]).toMatchObject({
                specifier: './later',
                resolution: 'unresolved',
            });
            expect(await listDependencyEdges(schema.pool, first.analysisRunId)).toEqual([]);

            fixture.files.set('src/later.ts', 'export const later = 2;\n');
            github.downloads.length = 0;
            const second = await fixture.ingest();

            // Only the new file is downloaded; the importer's copied reference is re-resolved.
            expect(github.downloads).toEqual(['src/later.ts']);
            expect((await listModuleReferences(schema.pool, second.analysisRunId))[0]).toMatchObject({
                path: 'src/index.ts',
                specifier: './later',
                resolution: 'resolved',
                resolvedPath: 'src/later.ts',
            });
            expect(
                (await listDependencyEdges(schema.pool, second.analysisRunId)).map((edge) => [
                    edge.sourcePath,
                    edge.targetPath,
                ])
            ).toEqual([['src/index.ts', 'src/later.ts']]);
        });

        it('marks the run failed on a download error and keeps the previous snapshot', async () => {
            const fixture = createFixtureRepository();
            const first = await fixture.ingest();
            const firstSymbols = await listSymbols(schema.pool, first.analysisRunId);
            const filesBefore = await schema.pool.query(
                'SELECT path, blob_sha, content_sha256 FROM repository_files WHERE repository_id = $1 ORDER BY path',
                [first.repositoryId]
            );

            // greeter.ts downloads successfully before types.ts fails.
            fixture.files.set('src/greeter.ts', 'export const greeting = 1;\n');
            fixture.files.set('src/types.ts', 'export type Id = string;\n');
            github.failingDownloads.add('src/types.ts');
            github.downloads.length = 0;

            await expect(fixture.ingest()).rejects.toThrow('simulated network failure downloading src/types.ts');
            expect(github.downloads).toEqual(['src/greeter.ts']);

            const failedRun = (
                await schema.pool.query(
                    'SELECT id, status, error_summary FROM analysis_runs WHERE repository_id = $1 ORDER BY created_at DESC LIMIT 1',
                    [first.repositoryId]
                )
            ).rows[0];
            expect(failedRun).toMatchObject({
                status: 'failed',
                error_summary: 'simulated network failure downloading src/types.ts',
            });

            for (const table of ['symbols', 'module_references', 'file_analyses', 'code_chunks', 'dependency_edges']) {
                expect(
                    await count(`SELECT count(*) AS n FROM ${table} WHERE analysis_run_id = $1`, [failedRun.id]),
                    table
                ).toBe(0);
            }

            const filesAfter = await schema.pool.query(
                'SELECT path, blob_sha, content_sha256 FROM repository_files WHERE repository_id = $1 ORDER BY path',
                [first.repositoryId]
            );
            expect(filesAfter.rows).toEqual(filesBefore.rows);
            expect((await getLatestSucceededRun(schema.pool, first.repositoryId))?.id).toBe(first.analysisRunId);
            expect(await listSymbols(schema.pool, first.analysisRunId)).toEqual(firstSymbols);

            // Once the network recovers, the same changes ingest normally.
            github.failingDownloads.clear();
            github.downloads.length = 0;
            const recovered = await fixture.ingest();
            expect([...github.downloads].sort()).toEqual(['src/greeter.ts', 'src/types.ts']);
            expect((await getLatestSucceededRun(schema.pool, first.repositoryId))?.id).toBe(recovered.analysisRunId);
        });

        it('stores the injected analyzer version and re-analyzes when it changes', async () => {
            const real = createSourceAnalyzer();
            const custom = wrapAnalyzer(real, { version: 'custom-analyzer@1' });
            const fixture = createFixtureRepository();

            try {
                const first = await fixture.ingest({ analyzer: custom });
                const stored = await schema.pool.query('SELECT analyzer_version FROM analysis_runs WHERE id = $1', [
                    first.analysisRunId,
                ]);
                expect(stored.rows[0].analyzer_version).toBe('custom-analyzer@1');
                expect(first.analysis.analyzerVersion).toBe('custom-analyzer@1');

                github.downloads.length = 0;
                const same = await fixture.ingest({ analyzer: custom });
                expect(same.analysis.reusedPreviousAnalysis).toBe(true);
                expect(github.downloads).toEqual([]);

                const different = await fixture.ingest({ analyzer: real });
                expect(different.analysis.reusedPreviousAnalysis).toBe(false);
                expect([...github.downloads].sort()).toEqual(Object.keys(FIXTURE).sort());
                expect(await listSymbols(schema.pool, different.analysisRunId)).toEqual(
                    await listSymbols(schema.pool, first.analysisRunId)
                );
            } finally {
                real.dispose();
            }
        });
    });

    it('never resurrects a run that restart recovery marked failed while it was still ingesting', async () => {
        const fixture = createFixtureRepository();
        const first = await fixture.ingest();
        const firstSymbols = await listSymbols(schema.pool, first.analysisRunId);
        fixture.files.set('src/types.ts', 'export interface Config {\n    renamed: string;\n}\n');

        const real = createSourceAnalyzer();
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let runId: string | null = null;

        try {
            const ingestion = fixture.ingest({
                onProgress: (event) => {
                    if (event.phase === 'run_created') {
                        runId = event.analysisRunId;
                    }
                },
                analyzer: {
                    version: real.version,
                    detectLanguage: real.detectLanguage,
                    dispose: () => undefined,
                    analyze: async (input) => {
                        await released;
                        return real.analyze(input);
                    },
                },
            });

            // While ingestion is still analyzing, another process's recovery fails the run.
            while (!runId) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            await schema.pool.query(
                "UPDATE analysis_runs SET status = 'failed', completed_at = now(), error_summary = 'Interrupted by recovery' WHERE id = $1",
                [runId]
            );
            release();

            await expect(ingestion).rejects.toThrow(/no longer running/);
        } finally {
            real.dispose();
        }

        const run = await schema.pool.query('SELECT status, error_summary FROM analysis_runs WHERE id = $1', [runId]);
        expect(run.rows[0]).toEqual({ status: 'failed', error_summary: 'Interrupted by recovery' });

        for (const table of ['symbols', 'module_references', 'file_analyses', 'code_chunks', 'dependency_edges']) {
            expect(await count(`SELECT count(*) AS n FROM ${table} WHERE analysis_run_id = $1`, [runId]), table).toBe(0);
        }

        // The late results were discarded: file metadata and the latest snapshot are unchanged.
        const typesBlob = await schema.pool.query(
            "SELECT blob_sha FROM repository_files WHERE repository_id = $1 AND path = 'src/types.ts'",
            [first.repositoryId]
        );
        expect(typesBlob.rows[0].blob_sha).toBe(createHash('sha1').update(FIXTURE['src/types.ts']!).digest('hex'));
        expect((await getLatestSucceededRun(schema.pool, first.repositoryId))?.id).toBe(first.analysisRunId);
        expect(await listSymbols(schema.pool, first.analysisRunId)).toEqual(firstSymbols);
    });
});
