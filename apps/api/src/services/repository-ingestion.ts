
import type { Pool } from 'pg';
import {
    getPublicRepository,
    getRepositoryFileTree,
    getGitHubBlobContent,
} from './github.js';
import {
    processFileContent,
    MAX_FILE_SIZE_BYTES,
} from './content-processor.js';
import { createCodeChunks } from './chunker.js';

interface IngestRepositoryInput {
    ownerUserId: string;
    owner: string;
    repo: string;
}

interface IngestRepositoryResult {
    repositoryId: string;
    analysisRunId: string;
    fullName: string;
    filesSynced: number;
    filesProcessed: number;
    filesSkipped: number;
    oversizedFiles: number;
    binaryFiles: number;
    chunksCreated: number;
    treeTruncated: boolean;
}

type RepositoryVisibility = 'public' | 'private' | 'internal';

interface ExistingFile {
    id: string;
    blob_sha: string | null;
    content_sha256: string | null;
}

interface PreparedFile {
    path: string;
    blobSha: string;
    sizeBytes: number;
    contentSha256: string | null;
    isBinary: boolean;
    indexed: boolean;
    chunks: ReturnType<typeof createCodeChunks>;
}

function getVisibility(value: string | undefined): RepositoryVisibility {
    if (
        value === 'public' ||
        value === 'private' ||
        value === 'internal'
    ) {
        return value;
    }

    throw new Error(`Unsupported GitHub repository visibility: ${value}`);
}

export async function ingestRepository(
    pool: Pool,
    input: IngestRepositoryInput
): Promise<IngestRepositoryResult> {
    // Retrieve GitHub metadata and the repository tree.
    const [metadata, tree] = await Promise.all([
        getPublicRepository(input.owner, input.repo),
        getRepositoryFileTree(input.owner, input.repo),
    ]);

    const visibility = getVisibility(metadata.visibility);

    let repositoryId: string;
    let analysisRunId: string;

    const existingFiles = new Map<string, ExistingFile>();

    // Create or update the repository and start an analysis run.
    const setupClient = await pool.connect();

    try {
        await setupClient.query('BEGIN');

        const repositoryResult = await setupClient.query(
            `
            INSERT INTO repositories (
                owner_user_id,
                github_repository_id,
                full_name,
                description,
                default_branch,
                visibility,
                html_url,
                head_commit_sha,
                indexing_status
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'indexing')
            ON CONFLICT (github_repository_id)
            DO UPDATE SET
                full_name = EXCLUDED.full_name,
                description = EXCLUDED.description,
                default_branch = EXCLUDED.default_branch,
                visibility = EXCLUDED.visibility,
                html_url = EXCLUDED.html_url,
                head_commit_sha = EXCLUDED.head_commit_sha,
                indexing_status = 'indexing',
                updated_at = now()
            WHERE repositories.owner_user_id = EXCLUDED.owner_user_id
            RETURNING id
            `,
            [
                input.ownerUserId,
                metadata.githubRepositoryId,
                metadata.fullName,
                metadata.description,
                metadata.defaultBranch,
                visibility,
                metadata.htmlUrl,
                tree.commitSha,
            ]
        );

        if (repositoryResult.rowCount !== 1) {
            throw new Error(
                'This GitHub repository is already associated with another CodeAtlas user.'
            );
        }

        repositoryId = repositoryResult.rows[0].id;

        const existingFileResult = await setupClient.query(
            `
            SELECT id, path, blob_sha, content_sha256
            FROM repository_files
            WHERE repository_id = $1
            `,
            [repositoryId]
        );

        for (const file of existingFileResult.rows) {
            existingFiles.set(file.path, {
                id: file.id,
                blob_sha: file.blob_sha,
                content_sha256: file.content_sha256,
            });
        }

        const analysisRunResult = await setupClient.query(
            `
            INSERT INTO analysis_runs (
                repository_id,
                commit_sha,
                analyzer_version,
                status,
                started_at
            )
            VALUES ($1, $2, $3, 'running', now())
            RETURNING id
            `,
            [repositoryId, tree.commitSha, 'codeatlas-v1']
        );

        analysisRunId = analysisRunResult.rows[0].id;

        await setupClient.query('COMMIT');
    } catch (error) {
        try {
            await setupClient.query('ROLLBACK');
        } catch (rollbackError) {
            console.error('Database rollback failed:', rollbackError);
        }

        throw error;
    } finally {
        setupClient.release();
    }

    try {
        const preparedFiles: PreparedFile[] = [];

        let filesProcessed = 0;
        let filesSkipped = 0;
        let oversizedFiles = 0;
        let binaryFiles = 0;
        let chunksCreated = 0;

        // Download and process only files that have changed.
        for (const file of tree.files) {
            const existingFile = existingFiles.get(file.path);

            const unchanged =
                existingFile?.blob_sha === file.sha &&
                existingFile.content_sha256 !== null;

            if (unchanged) {
                filesSkipped++;
                continue;
            }

            // Skip oversized files before downloading them.
            if (
                file.size !== null &&
                file.size > MAX_FILE_SIZE_BYTES
            ) {
                preparedFiles.push({
                    path: file.path,
                    blobSha: file.sha,
                    sizeBytes: file.size,
                    contentSha256: null,
                    isBinary: false,
                    indexed: false,
                    chunks: [],
                });

                oversizedFiles++;
                continue;
            }

            const buffer = await getGitHubBlobContent(
                input.owner,
                input.repo,
                file.sha
            );

            // Check the actual downloaded size as well.
            if (buffer.length > MAX_FILE_SIZE_BYTES) {
                preparedFiles.push({
                    path: file.path,
                    blobSha: file.sha,
                    sizeBytes: buffer.length,
                    contentSha256: null,
                    isBinary: false,
                    indexed: false,
                    chunks: [],
                });

                oversizedFiles++;
                continue;
            }

            const processed = processFileContent(buffer);

            const chunks = processed.content !== null
                ? createCodeChunks(processed.content)
                : [];

            if (processed.isBinary) {
                binaryFiles++;
            }

            chunksCreated += chunks.length;
            filesProcessed++;

            preparedFiles.push({
                path: file.path,
                blobSha: file.sha,
                sizeBytes: processed.sizeBytes,
                contentSha256: processed.contentSha256,
                isBinary: processed.isBinary,
                indexed: true,
                chunks,
            });
        }

        // Persist processed files and chunks in one transaction.
        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            for (const file of preparedFiles) {
                const fileResult = await client.query(
                    `
                    INSERT INTO repository_files (
                        repository_id,
                        path,
                        size_bytes,
                        content_sha256,
                        blob_sha,
                        is_binary,
                        is_ignored,
                        indexed_at
                    )
                    VALUES (
                        $1, $2, $3, $4, $5, $6, false,
                        CASE WHEN $7 THEN now() ELSE NULL END
                    )
                    ON CONFLICT (repository_id, path)
                    DO UPDATE SET
                        size_bytes = EXCLUDED.size_bytes,
                        content_sha256 = EXCLUDED.content_sha256,
                        blob_sha = EXCLUDED.blob_sha,
                        is_binary = EXCLUDED.is_binary,
                        indexed_at = EXCLUDED.indexed_at
                    RETURNING id
                    `,
                    [
                        repositoryId,
                        file.path,
                        file.sizeBytes,
                        file.contentSha256,
                        file.blobSha,
                        file.isBinary,
                        file.indexed,
                    ]
                );

                const repositoryFileId = fileResult.rows[0].id;

                for (const chunk of file.chunks) {
                    await client.query(
                        `
                        INSERT INTO code_chunks (
                            repository_file_id,
                            analysis_run_id,
                            chunk_index,
                            start_line,
                            end_line,
                            content,
                            content_sha256
                        )
                        VALUES ($1, $2, $3, $4, $5, $6, $7)
                        `,
                        [
                            repositoryFileId,
                            analysisRunId,
                            chunk.chunkIndex,
                            chunk.startLine,
                            chunk.endLine,
                            chunk.content,
                            chunk.contentSha256,
                        ]
                    );
                }
            }

            // Copy chunks for unchanged files into this analysis run.
            // This gives each successful run a complete repository snapshot
            // without downloading unchanged source files again.
            for (const file of tree.files) {
                if (!existingFiles.has(file.path)) {
                    continue;
                }

                const existingFile = existingFiles.get(file.path)!;

                const unchanged =
                    existingFile.blob_sha === file.sha &&
                    existingFile.content_sha256 !== null;

                if (!unchanged) {
                    continue;
                }

                await client.query(
                    `

INSERT INTO code_chunks (
    repository_file_id,
    analysis_run_id,
    chunk_index,
    start_line,
    end_line,
    content,
    content_sha256,
    metadata
)
SELECT
    c.repository_file_id,
    $2,
    c.chunk_index,
    c.start_line,
    c.end_line,
    c.content,
    c.content_sha256,
    c.metadata
FROM code_chunks c
WHERE c.repository_file_id = $1
  AND c.analysis_run_id = (
      SELECT previous_run.id
      FROM analysis_runs previous_run
      WHERE previous_run.repository_id = (
          SELECT repository_id
          FROM repository_files
          WHERE id = $1
      )
      AND previous_run.status = 'succeeded'
      ORDER BY
          previous_run.completed_at DESC NULLS LAST,
          previous_run.created_at DESC
      LIMIT 1
  )

                    `,
                    [existingFile.id, analysisRunId]
                );
            }

            // Only remove missing files when GitHub returned a complete tree.
            if (!tree.truncated) {
                const currentPaths = tree.files.map((file) => file.path);

                await client.query(
                    `
                    DELETE FROM repository_files
                    WHERE repository_id = $1
                      AND NOT (path = ANY($2::text[]))
                    `,
                    [repositoryId, currentPaths]
                );
            }

            const stats = {
                totalFiles: tree.files.length,
                filesProcessed,
                filesSkipped,
                oversizedFiles,
                binaryFiles,
                chunksCreated,
                treeTruncated: tree.truncated,
            };

            await client.query(
                `
                UPDATE analysis_runs
                SET
                    status = 'succeeded',
                    completed_at = now(),
                    stats = $2::jsonb
                WHERE id = $1
                `,
                [analysisRunId, JSON.stringify(stats)]
            );

            await client.query(
                `
                UPDATE repositories
                SET
                    indexing_status = 'ready',
                    last_indexed_at = now(),
                    updated_at = now()
                WHERE id = $1
                `,
                [repositoryId]
            );

            await client.query('COMMIT');
        } catch (error) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Database rollback failed:', rollbackError);
            }

            throw error;
        } finally {
            client.release();
        }

        return {
            repositoryId,
            analysisRunId,
            fullName: metadata.fullName,
            filesSynced: tree.files.length,
            filesProcessed,
            filesSkipped,
            oversizedFiles,
            binaryFiles,
            chunksCreated,
            treeTruncated: tree.truncated,
        };
    } catch (error) {
        // Preserve the failed run so indexing errors remain observable.
        try {
            await pool.query(
                `
                UPDATE analysis_runs
                SET
                    status = 'failed',
                    completed_at = now(),
                    error_summary = $2
                WHERE id = $1
                `,
                [
                    analysisRunId,
                    error instanceof Error
                        ? error.message
                        : String(error),
                ]
            );

            await pool.query(
                `
                UPDATE repositories
                SET
                    indexing_status = 'failed',
                    updated_at = now()
                WHERE id = $1
                `,
                [repositoryId]
            );
        } catch (statusError) {
            console.error('Failed to record indexing failure:', statusError);
        }

        throw error;
    }
}
