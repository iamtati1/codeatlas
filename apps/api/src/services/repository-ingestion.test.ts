
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

const githubMocks = vi.hoisted(() => ({
    getPublicRepository: vi.fn(),
    getRepositoryFileTree: vi.fn(),
    getGitHubBlobContent: vi.fn(),
}));

vi.mock('./github.js', () => githubMocks);

import { ANALYZER_VERSION } from '../analysis/index.js';
import { ingestRepository } from './repository-ingestion.js';

const repositoryMetadata = {
    githubRepositoryId: 12345,
    owner: 'octocat',
    name: 'hello-world',
    fullName: 'octocat/hello-world',
    description: 'A test repository',
    defaultBranch: 'main',
    visibility: 'public',
    htmlUrl: 'https://github.com/octocat/hello-world',
};

const repositoryTree = {
    files: [
        {
            path: 'src/index.ts',
            sha: 'blob-sha-1',
            size: 25,
        },
    ],
    truncated: false,
    commitSha: 'commit-sha-1',
};

/**
 * Result for statements a test does not stub. Like a real database, marking
 * the still-running analysis run as succeeded affects exactly one row.
 */
function fallbackResult(sql: string) {
    const marksRunSucceeded = sql.includes('UPDATE analysis_runs') && sql.includes("status = 'succeeded'");
    return { rowCount: marksRunSucceeded ? 1 : 0, rows: [] };
}

/** Batched file upsert result: one row (id and path) per path, in order. */
function upsertedFiles(params: unknown[] | undefined) {
    const paths = (params?.[1] ?? []) as string[];
    return paths.map((path, index) => ({ id: `repository-file-id-${index + 1}`, path }));
}

const queryMock = vi.fn();
const releaseMock = vi.fn();

const databaseClient = {
    query: queryMock,
    release: releaseMock,
};

const pool = {
    connect: vi.fn().mockResolvedValue(databaseClient),
    query: vi.fn(),
} as unknown as Pool;

describe('ingestRepository', () => {
    beforeEach(() => {
        vi.clearAllMocks();

        githubMocks.getPublicRepository.mockResolvedValue(
            repositoryMetadata
        );

        githubMocks.getRepositoryFileTree.mockResolvedValue(
            repositoryTree
        );

        githubMocks.getGitHubBlobContent.mockResolvedValue(
            Buffer.from('console.log("Hello");\n')
        );

        queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
            if (sql.includes('INSERT INTO repositories')) {
                return {
                    rowCount: 1,
                    rows: [{ id: 'repository-id-1' }],
                };
            }

            if (sql.includes('SELECT id, path, blob_sha')) {
                return {
                    rowCount: 0,
                    rows: [],
                };
            }

            if (sql.includes('INSERT INTO analysis_runs')) {
                return {
                    rowCount: 1,
                    rows: [{ id: 'analysis-run-id-1' }],
                };
            }

            if (sql.includes('INSERT INTO repository_files')) {
                return {
                    rowCount: 1,
                    rows: upsertedFiles(params),
                };
            }

            return fallbackResult(sql);
        });
    });

    it('ingests a new repository and creates code chunks', async () => {
        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.repositoryId).toBe('repository-id-1');
        expect(result.analysisRunId).toBe('analysis-run-id-1');
        expect(result.fullName).toBe('octocat/hello-world');
        expect(result.filesSynced).toBe(1);
        expect(result.filesProcessed).toBe(1);
        expect(result.filesSkipped).toBe(0);
        expect(result.chunksCreated).toBe(1);

        expect(githubMocks.getGitHubBlobContent).toHaveBeenCalledWith(
            'octocat',
            'hello-world',
            'blob-sha-1',
            { signal: undefined }
        );

        expect(queryMock).toHaveBeenCalledWith('COMMIT');
        expect(releaseMock).toHaveBeenCalled();
    });

    it('skips downloading unchanged files', async () => {
        queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
            if (sql.includes('INSERT INTO repositories')) {
                return {
                    rowCount: 1,
                    rows: [{ id: 'repository-id-1' }],
                };
            }

            if (sql.includes('SELECT id, path, blob_sha')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            id: 'repository-file-id-1',
                            path: 'src/index.ts',
                            blob_sha: 'blob-sha-1',
                            content_sha256: 'existing-content-hash',
                            is_binary: false,
                            size_bytes: '25',
                        },
                    ],
                };
            }

            if (sql.includes('SELECT id, analyzer_version')) {
                return {
                    rowCount: 1,
                    rows: [{ id: 'previous-run-id-1', analyzer_version: ANALYZER_VERSION }],
                };
            }

            if (sql.includes('SELECT repository_file_id, status')) {
                return {
                    rowCount: 1,
                    rows: [{ repository_file_id: 'repository-file-id-1', status: 'analyzed' }],
                };
            }

            if (sql.includes('INSERT INTO analysis_runs')) {
                return {
                    rowCount: 1,
                    rows: [{ id: 'analysis-run-id-2' }],
                };
            }

            return fallbackResult(sql);
        });

        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.filesSkipped).toBe(1);
        expect(result.filesProcessed).toBe(0);

        expect(githubMocks.getGitHubBlobContent).not.toHaveBeenCalled();

        // Chunks and analysis are both copied from the exact previous run
        // captured during setup.
        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO code_chunks'),
            [['repository-file-id-1'], 'analysis-run-id-2', 'previous-run-id-1']
        );
        // The stored search vector is copied, not recomputed (migration 006).
        const copy = queryMock.mock.calls.find(([statement]) => String(statement).includes('FROM code_chunks c'));
        expect(String(copy?.[0])).toMatch(/metadata,\s+search_vector\s*\)/);
        expect(String(copy?.[0])).toContain('c.search_vector');
        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO symbols'),
            ['previous-run-id-1', 'analysis-run-id-2', ['repository-file-id-1']]
        );

        // The latest successful run is looked up once, during setup only.
        const latestRunLookups = queryMock.mock.calls.filter(([statement]) =>
            /SELECT[\s\S]+FROM analysis_runs/.test(String(statement))
        );
        expect(latestRunLookups).toHaveLength(1);
    });

    it('downloads and processes files that have changed', async () => {
        queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
            if (sql.includes('INSERT INTO repositories')) {
                return {
                    rowCount: 1,
                    rows: [{ id: 'repository-id-1' }],
                };
            }

            if (sql.includes('SELECT id, path, blob_sha')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            id: 'repository-file-id-1',
                            path: 'src/index.ts',
                            blob_sha: 'old-blob-sha',
                            content_sha256: 'old-content-hash',
                        },
                    ],
                };
            }

            if (sql.includes('INSERT INTO analysis_runs')) {
                return {
                    rowCount: 1,
                    rows: [{ id: 'analysis-run-id-3' }],
                };
            }

            if (sql.includes('INSERT INTO repository_files')) {
                return {
                    rowCount: 1,
                    rows: upsertedFiles(params),
                };
            }

            return fallbackResult(sql);
        });

        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.filesProcessed).toBe(1);
        expect(result.filesSkipped).toBe(0);
        expect(result.chunksCreated).toBe(1);

        expect(githubMocks.getGitHubBlobContent).toHaveBeenCalledWith(
            'octocat',
            'hello-world',
            'blob-sha-1',
            { signal: undefined }
        );

        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO repository_files'),
            expect.arrayContaining([
                'repository-id-1',
                ['src/index.ts'],
            ])
        );
    });
    it('identifies binary files without creating code chunks', async () => {
        githubMocks.getGitHubBlobContent.mockResolvedValue(
            Buffer.from([0x00, 0x01, 0x02, 0x03])
        );

        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.filesProcessed).toBe(1);
        expect(result.binaryFiles).toBe(1);
        expect(result.chunksCreated).toBe(0);

        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO repository_files'),
            expect.arrayContaining([
                'repository-id-1',
                ['src/index.ts'],
            ])
        );

        expect(queryMock).not.toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO code_chunks'),
            expect.anything()
        );
    });
    it('skips oversized files without downloading their contents', async () => {
        githubMocks.getRepositoryFileTree.mockResolvedValue({
            ...repositoryTree,
            files: [
                {
                    path: 'src/large-file.ts',
                    sha: 'large-blob-sha',
                    size: 1_000_001,
                },
            ],
        });

        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.oversizedFiles).toBe(1);
        expect(result.filesProcessed).toBe(0);
        expect(result.chunksCreated).toBe(0);

        expect(githubMocks.getGitHubBlobContent).not.toHaveBeenCalled();
    });

    it('analyzes downloaded source files and persists the results in the same transaction', async () => {
        githubMocks.getGitHubBlobContent.mockResolvedValue(
            Buffer.from("import { a } from './a';\nexport function main() {}\n")
        );

        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.analysis).toMatchObject({
            analyzerVersion: ANALYZER_VERSION,
            filesAnalyzed: 1,
            symbolsPersisted: 1,
            moduleReferencesPersisted: 1,
        });

        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO analysis_runs'),
            ['repository-id-1', 'commit-sha-1', ANALYZER_VERSION]
        );

        const sql = queryMock.mock.calls.map(([statement]) => String(statement));
        const indexOf = (fragment: string) => sql.findIndex((statement) => statement.includes(fragment));

        expect(indexOf('INSERT INTO file_analyses')).toBeGreaterThan(indexOf('INSERT INTO repository_files'));
        expect(indexOf('INSERT INTO symbols')).toBeGreaterThan(-1);
        expect(indexOf('INSERT INTO module_references')).toBeGreaterThan(-1);
        expect(indexOf('UPDATE analysis_runs')).toBeGreaterThan(indexOf('FROM module_references mr'));
        const lastCommit = sql.lastIndexOf('COMMIT');

        expect(lastCommit).toBeGreaterThan(indexOf('UPDATE analysis_runs'));
    });

    it('re-downloads unchanged files when the previous run used another analyzer version', async () => {
        queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
            if (sql.includes('INSERT INTO repositories')) {
                return { rowCount: 1, rows: [{ id: 'repository-id-1' }] };
            }

            if (sql.includes('SELECT id, path, blob_sha')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            id: 'repository-file-id-1',
                            path: 'src/index.ts',
                            blob_sha: 'blob-sha-1',
                            content_sha256: 'existing-content-hash',
                        },
                    ],
                };
            }

            if (sql.includes('SELECT id, analyzer_version')) {
                return { rowCount: 1, rows: [{ id: 'previous-run-id', analyzer_version: 'codeatlas-v1' }] };
            }

            if (sql.includes('INSERT INTO analysis_runs')) {
                return { rowCount: 1, rows: [{ id: 'analysis-run-id-4' }] };
            }

            if (sql.includes('INSERT INTO repository_files')) {
                return { rowCount: 1, rows: upsertedFiles(params) };
            }

            return fallbackResult(sql);
        });

        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.analysis.reusedPreviousAnalysis).toBe(false);
        expect(result.filesSkipped).toBe(0);
        expect(result.filesProcessed).toBe(1);
        expect(githubMocks.getGitHubBlobContent).toHaveBeenCalledWith('octocat', 'hello-world', 'blob-sha-1', { signal: undefined });

        // Neither chunks nor analysis are copied from the outdated run.
        expect(queryMock).not.toHaveBeenCalledWith(
            expect.stringContaining('FROM code_chunks c'),
            expect.anything()
        );
        expect(queryMock).not.toHaveBeenCalledWith(
            expect.stringContaining('FROM symbols'),
            expect.anything()
        );
    });

    it('uses and does not dispose an injected analyzer', async () => {
        const analyzer = {
            version: 'test-analyzer',
            detectLanguage: vi.fn(() => 'typescript' as const),
            analyze: vi.fn(async () => ({
                status: 'skipped' as const,
                reason: 'minified' as const,
                language: 'typescript' as const,
            })),
            dispose: vi.fn(),
        };

        const result = await ingestRepository(
            pool,
            { ownerUserId: 'user-id-1', owner: 'octocat', repo: 'hello-world' },
            { analyzer }
        );

        expect(analyzer.analyze).toHaveBeenCalledWith({
            path: 'src/index.ts',
            content: 'console.log("Hello");\n',
        });
        expect(analyzer.dispose).not.toHaveBeenCalled();
        expect(result.analysis.filesSkippedByAnalyzer).toBe(1);
        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO file_analyses'),
            expect.arrayContaining(['analysis-run-id-1', 'repository-file-id-1', 'skipped', 'minified'])
        );
    });

    describe('analyzer version and selective reuse', () => {
        interface MockState {
            previousRun?: { id: string; analyzer_version: string } | null;
            existingFile?: Record<string, unknown> | null;
            outcomes?: { repository_file_id: string; status: string }[];
        }

        const existingTextFile = {
            id: 'repository-file-id-1',
            path: 'src/index.ts',
            blob_sha: 'blob-sha-1',
            content_sha256: 'existing-content-hash',
            is_binary: false,
            size_bytes: '25',
        };

        function mockDatabase(state: MockState) {
            queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
                if (sql.includes('INSERT INTO repositories')) {
                    return { rowCount: 1, rows: [{ id: 'repository-id-1' }] };
                }

                if (sql.includes('SELECT id, path, blob_sha')) {
                    const rows = state.existingFile === null ? [] : [state.existingFile ?? existingTextFile];
                    return { rowCount: rows.length, rows };
                }

                if (sql.includes('SELECT id, analyzer_version')) {
                    const rows = state.previousRun ? [state.previousRun] : [];
                    return { rowCount: rows.length, rows };
                }

                if (sql.includes('SELECT repository_file_id, status')) {
                    const rows = state.outcomes ?? [];
                    return { rowCount: rows.length, rows };
                }

                if (sql.includes('INSERT INTO analysis_runs')) {
                    return { rowCount: 1, rows: [{ id: 'analysis-run-id-5' }] };
                }

                if (sql.includes('INSERT INTO repository_files')) {
                    return { rowCount: 1, rows: upsertedFiles(params) };
                }

                return fallbackResult(sql);
            });
        }

        function customAnalyzer(version: string) {
            return {
                version,
                detectLanguage: vi.fn(() => 'typescript' as const),
                analyze: vi.fn(async () => ({
                    status: 'skipped' as const,
                    reason: 'minified' as const,
                    language: 'typescript' as const,
                })),
                dispose: vi.fn(),
            };
        }

        const ingest = (analyzer?: ReturnType<typeof customAnalyzer>) =>
            ingestRepository(
                pool,
                { ownerUserId: 'user-id-1', owner: 'octocat', repo: 'hello-world' },
                analyzer ? { analyzer } : {}
            );

        it('records the injected analyzer version on the run and in the summary', async () => {
            mockDatabase({ existingFile: null });
            const analyzer = customAnalyzer('custom-analyzer@7');

            const result = await ingest(analyzer);

            expect(queryMock).toHaveBeenCalledWith(
                expect.stringContaining('INSERT INTO analysis_runs'),
                ['repository-id-1', 'commit-sha-1', 'custom-analyzer@7']
            );
            expect(result.analysis.analyzerVersion).toBe('custom-analyzer@7');
        });

        it('reuses analysis from a previous run made by the same injected analyzer version', async () => {
            mockDatabase({
                previousRun: { id: 'previous-run-id-1', analyzer_version: 'custom-analyzer@7' },
                outcomes: [{ repository_file_id: 'repository-file-id-1', status: 'analyzed' }],
            });
            const analyzer = customAnalyzer('custom-analyzer@7');

            const result = await ingest(analyzer);

            expect(result.analysis.reusedPreviousAnalysis).toBe(true);
            expect(result.filesSkipped).toBe(1);
            expect(analyzer.analyze).not.toHaveBeenCalled();
            expect(githubMocks.getGitHubBlobContent).not.toHaveBeenCalled();
        });

        it('re-analyzes when the injected analyzer version differs from the previous run', async () => {
            mockDatabase({
                previousRun: { id: 'previous-run-id-1', analyzer_version: ANALYZER_VERSION },
                outcomes: [{ repository_file_id: 'repository-file-id-1', status: 'analyzed' }],
            });
            const analyzer = customAnalyzer('custom-analyzer@8');

            const result = await ingest(analyzer);

            expect(result.analysis.reusedPreviousAnalysis).toBe(false);
            expect(result.filesProcessed).toBe(1);
            expect(analyzer.analyze).toHaveBeenCalledTimes(1);
            expect(githubMocks.getGitHubBlobContent).toHaveBeenCalledTimes(1);
        });

        it.each([
            ['failed', { filesRetried: 1, filesMissingFromSnapshot: 0 }],
            ['timed_out', { filesRetried: 1, filesMissingFromSnapshot: 0 }],
            [null, { filesRetried: 0, filesMissingFromSnapshot: 1 }],
        ] as const)(
            'downloads an unchanged text file whose previous outcome is %s again',
            async (previousStatus, counters) => {
                mockDatabase({
                    previousRun: { id: 'previous-run-id-1', analyzer_version: ANALYZER_VERSION },
                    outcomes: previousStatus
                        ? [{ repository_file_id: 'repository-file-id-1', status: previousStatus }]
                        : [],
                });

                const result = await ingest();

                expect(result.filesProcessed).toBe(1);
                expect(result.filesSkipped).toBe(0);
                expect(result.analysis).toMatchObject(counters);
                expect(githubMocks.getGitHubBlobContent).toHaveBeenCalledWith('octocat', 'hello-world', 'blob-sha-1', { signal: undefined });

                // The retried file is not also copied forward.
                expect(queryMock).not.toHaveBeenCalledWith(
                    expect.stringContaining('INSERT INTO code_chunks'),
                    expect.arrayContaining(['previous-run-id-1'])
                );
            }
        );

        it.each([
            ['skipped', 'skipped'],
            ['analyzed', 'analyzed'],
        ])('reuses an unchanged text file whose previous outcome is %s', async (_label, status) => {
            mockDatabase({
                previousRun: { id: 'previous-run-id-1', analyzer_version: ANALYZER_VERSION },
                outcomes: [{ repository_file_id: 'repository-file-id-1', status }],
            });

            const result = await ingest();

            expect(result.filesSkipped).toBe(1);
            expect(result.analysis).toMatchObject({ filesRetried: 0, filesMissingFromSnapshot: 0 });
            expect(githubMocks.getGitHubBlobContent).not.toHaveBeenCalled();
        });

        it.each([
            ['binary', { is_binary: true, size_bytes: '4' }],
            ['empty', { is_binary: false, size_bytes: '0' }],
        ])('reuses an unchanged %s file that has no analysis outcome', async (_label, metadata) => {
            mockDatabase({
                previousRun: { id: 'previous-run-id-1', analyzer_version: ANALYZER_VERSION },
                existingFile: { ...existingTextFile, ...metadata },
                outcomes: [],
            });

            const result = await ingest();

            expect(result.filesSkipped).toBe(1);
            expect(result.analysis).toMatchObject({ filesRetried: 0, filesMissingFromSnapshot: 0 });
            expect(githubMocks.getGitHubBlobContent).not.toHaveBeenCalled();
        });

        it('keeps first-ingestion behaviour when there is no previous successful run', async () => {
            mockDatabase({ previousRun: null, outcomes: [] });

            const result = await ingest();

            expect(result.filesSkipped).toBe(1);
            expect(result.analysis).toMatchObject({ filesRetried: 0, filesMissingFromSnapshot: 0 });
            expect(queryMock).not.toHaveBeenCalledWith(
                expect.stringContaining('SELECT repository_file_id, status'),
                expect.anything()
            );
            expect(queryMock).not.toHaveBeenCalledWith(
                expect.stringContaining('INSERT INTO code_chunks'),
                expect.anything()
            );
        });
    });

    describe('progress reporting', () => {
        it('reports phases in order with honest file counts', async () => {
            githubMocks.getRepositoryFileTree.mockResolvedValue({
                ...repositoryTree,
                files: [
                    { path: 'src/index.ts', sha: 'blob-sha-1', size: 25 },
                    { path: 'src/huge.ts', sha: 'blob-sha-2', size: 2_000_000 },
                ],
            });
            const events: unknown[] = [];

            await ingestRepository(
                pool,
                { ownerUserId: 'user-id-1', owner: 'octocat', repo: 'hello-world' },
                { onProgress: (event) => events.push(event) }
            );

            expect(events).toEqual([
                { phase: 'fetching_repository' },
                { phase: 'run_created', repositoryId: 'repository-id-1', analysisRunId: 'analysis-run-id-1' },
                { phase: 'processing_files', processed: 0, total: 2, downloaded: 0 },
                { phase: 'processing_files', processed: 1, total: 2, downloaded: 1 },
                // The oversized file is examined but never downloaded.
                { phase: 'processing_files', processed: 2, total: 2, downloaded: 1 },
                { phase: 'persisting' },
                { phase: 'resolving_dependencies' },
            ]);
        });

        it('does not report run_created when setup fails', async () => {
            githubMocks.getPublicRepository.mockRejectedValue(new Error('GitHub unavailable'));
            const events: unknown[] = [];

            await expect(
                ingestRepository(
                    pool,
                    { ownerUserId: 'user-id-1', owner: 'octocat', repo: 'hello-world' },
                    { onProgress: (event) => events.push(event) }
                )
            ).rejects.toThrow('GitHub unavailable');

            expect(events).toEqual([{ phase: 'fetching_repository' }]);
        });

        it('keeps ingesting when the progress callback throws', async () => {
            const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

            try {
                const result = await ingestRepository(
                    pool,
                    { ownerUserId: 'user-id-1', owner: 'octocat', repo: 'hello-world' },
                    {
                        onProgress: () => {
                            throw new Error('listener bug');
                        },
                    }
                );

                expect(result.filesProcessed).toBe(1);
                expect(queryMock).toHaveBeenCalledWith('COMMIT');
                expect(errorSpy).toHaveBeenCalledWith('Ingestion progress callback failed:', 'Error: listener bug');
            } finally {
                errorSpy.mockRestore();
            }
        });
    });

    it('rolls back instead of resurrecting a run that is no longer running', async () => {
        const baseline = queryMock.getMockImplementation()!;
        queryMock.mockImplementation(async (sql: string, ...rest: unknown[]) =>
            sql.includes('UPDATE analysis_runs') && sql.includes("status = 'succeeded'")
                ? { rowCount: 0, rows: [] }
                : baseline(sql, ...rest)
        );

        await expect(
            ingestRepository(pool, { ownerUserId: 'user-id-1', owner: 'octocat', repo: 'hello-world' })
        ).rejects.toThrow(/no longer running/);

        const statements = queryMock.mock.calls.map(([statement]) => String(statement));
        expect(statements.at(-1)).not.toBe('COMMIT');
        expect(statements).toContain('ROLLBACK');
        expect(pool.query).toHaveBeenCalledWith(
            expect.stringContaining("WHERE id = $1 AND status = 'running'"),
            ['analysis-run-id-1', expect.stringContaining('no longer running')]
        );
    });
});
