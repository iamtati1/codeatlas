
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

        queryMock.mockImplementation(async (sql: string) => {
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
                    rows: [{ id: 'repository-file-id-1' }],
                };
            }

            return {
                rowCount: 0,
                rows: [],
            };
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
            'blob-sha-1'
        );

        expect(queryMock).toHaveBeenCalledWith('COMMIT');
        expect(releaseMock).toHaveBeenCalled();
    });

    it('skips downloading unchanged files', async () => {
        queryMock.mockImplementation(async (sql: string) => {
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
                        },
                    ],
                };
            }

            if (sql.includes('INSERT INTO analysis_runs')) {
                return {
                    rowCount: 1,
                    rows: [{ id: 'analysis-run-id-2' }],
                };
            }

            return {
                rowCount: 0,
                rows: [],
            };
        });

        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.filesSkipped).toBe(1);
        expect(result.filesProcessed).toBe(0);

        expect(githubMocks.getGitHubBlobContent).not.toHaveBeenCalled();

        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO code_chunks'),
            ['repository-file-id-1', 'analysis-run-id-2']
        );
    });

    it('downloads and processes files that have changed', async () => {
        queryMock.mockImplementation(async (sql: string) => {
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
                    rows: [{ id: 'repository-file-id-1' }],
                };
            }

            return {
                rowCount: 0,
                rows: [],
            };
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
            'blob-sha-1'
        );

        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO repository_files'),
            expect.arrayContaining([
                'repository-id-1',
                'src/index.ts',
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
                'src/index.ts',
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
        queryMock.mockImplementation(async (sql: string) => {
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
                return { rowCount: 1, rows: [{ id: 'repository-file-id-1' }] };
            }

            return { rowCount: 0, rows: [] };
        });

        const result = await ingestRepository(pool, {
            ownerUserId: 'user-id-1',
            owner: 'octocat',
            repo: 'hello-world',
        });

        expect(result.analysis.reusedPreviousAnalysis).toBe(false);
        expect(result.filesSkipped).toBe(0);
        expect(result.filesProcessed).toBe(1);
        expect(githubMocks.getGitHubBlobContent).toHaveBeenCalledWith('octocat', 'hello-world', 'blob-sha-1');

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
});
