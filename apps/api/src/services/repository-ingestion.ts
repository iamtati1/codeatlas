
import type { Pool, PoolClient } from 'pg';
import {
    getPublicRepository,
    getRepositoryFileTree,
    getGitHubBlobContent,
} from './github.js';
import {
    processFileContent,
    MAX_FILE_SIZE_BYTES,
} from './content-processor.js';
import { describeError } from '../http/errors.js';
import { createCodeChunks } from './chunker.js';
import {
    createSourceAnalyzer,
    type AnalysisResult,
    type LanguageId,
    type SourceAnalyzer,
} from '../analysis/index.js';
import {
    copyFileAnalysesForward,
    persistFileAnalysis,
} from './analysis-persistence.js';
import {
    resolveRunDependencies,
    type DependencyResolutionStats,
} from './dependency-persistence.js';

interface IngestRepositoryInput {
    ownerUserId: string;
    owner: string;
    repo: string;
}

/**
 * Progress reported while an ingestion runs, in this order:
 * fetching_repository → run_created → processing_files (repeated) →
 * persisting → resolving_dependencies. No percentages are implied:
 * `processed`/`total` counts files examined, `downloaded` counts blobs
 * fetched from GitHub.
 */
export type IngestionProgressEvent =
    | { phase: 'fetching_repository' }
    | { phase: 'run_created'; repositoryId: string; analysisRunId: string }
    | { phase: 'processing_files'; processed: number; total: number; downloaded: number }
    | { phase: 'persisting' }
    | { phase: 'resolving_dependencies' };

export interface IngestRepositoryOptions {
    /**
     * Analyzer to use. When omitted, one is created for this ingestion and
     * disposed afterwards.
     */
    analyzer?: SourceAnalyzer;
    /**
     * Called synchronously as ingestion advances. It must not throw; if it
     * does, the error is logged and ingestion continues.
     */
    onProgress?: (event: IngestionProgressEvent) => void;
    /**
     * Cancels outstanding GitHub requests and retry waits. The runner aborts
     * it only when a shutdown cannot wait for the job to finish.
     */
    signal?: AbortSignal;
}

export interface IngestionAnalysisSummary {
    /** The `version` of the analyzer that produced this run. */
    analyzerVersion: string;
    /** False when the previous successful run used another analyzer version, forcing re-analysis. */
    reusedPreviousAnalysis: boolean;
    /** Unchanged files downloaded again because their previous outcome was `failed` or `timed_out`. */
    filesRetried: number;
    /** Unchanged text files downloaded again because the previous snapshot has no outcome for them. */
    filesMissingFromSnapshot: number;
    filesAnalyzed: number;
    filesSkippedByAnalyzer: number;
    filesTimedOut: number;
    filesFailed: number;
    symbolsPersisted: number;
    moduleReferencesPersisted: number;
    duplicateSymbolsDropped: number;
    dependencies: DependencyResolutionStats;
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
    analysis: IngestionAnalysisSummary;
}

type RepositoryVisibility = 'public' | 'private' | 'internal';

interface ExistingFile {
    id: string;
    blob_sha: string | null;
    content_sha256: string | null;
    is_binary: boolean;
    /** BIGINT: node-postgres returns it as a string. */
    size_bytes: string | number;
}

/**
 * How a file in the current tree relates to the previous successful snapshot:
 * - reuse:   unchanged and the previous snapshot holds a reusable result;
 *            its chunks and analysis are copied forward
 * - changed: new, modified, or not reusable for this analyzer version
 * - retry:   unchanged, but its previous outcome was `failed` or `timed_out`
 * - missing: unchanged text file with no outcome in the previous snapshot
 */
type FileReuseDecision = 'reuse' | 'changed' | 'retry' | 'missing';

interface PreparedFile {
    path: string;
    blobSha: string;
    sizeBytes: number;
    contentSha256: string | null;
    isBinary: boolean;
    indexed: boolean;
    chunks: ReturnType<typeof createCodeChunks>;
    language: LanguageId | null;
    /** Null for files that were not analyzed (oversized, binary, or empty). */
    analysis: AnalysisResult | null;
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
    input: IngestRepositoryInput,
    options: IngestRepositoryOptions = {}
): Promise<IngestRepositoryResult> {
    const analyzer = options.analyzer ?? createSourceAnalyzer();

    try {
        return await runIngestion(pool, input, analyzer, options.onProgress, options.signal);
    } finally {
        if (!options.analyzer) {
            analyzer.dispose();
        }
    }
}

async function runIngestion(
    pool: Pool,
    input: IngestRepositoryInput,
    analyzer: SourceAnalyzer,
    onProgress: IngestRepositoryOptions['onProgress'],
    signal?: AbortSignal
): Promise<IngestRepositoryResult> {
    const reportProgress = (event: IngestionProgressEvent) => {
        try {
            onProgress?.(event);
        } catch (error) {
            console.error('Ingestion progress callback failed:', describeError(error));
        }
    };

    reportProgress({ phase: 'fetching_repository' });

    // Retrieve GitHub metadata and the repository tree.
    const [metadata, tree] = await Promise.all([
        getPublicRepository(input.owner, input.repo, { signal }),
        getRepositoryFileTree(input.owner, input.repo, { signal }),
    ]);

    const visibility = getVisibility(metadata.visibility);

    let repositoryId: string;
    let analysisRunId: string;
    let previousRun: { id: string; analyzer_version: string } | null = null;
    const previousOutcomes = new Map<string, string>();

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
            SELECT id, path, blob_sha, content_sha256, is_binary, size_bytes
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
                is_binary: file.is_binary,
                size_bytes: file.size_bytes,
            });
        }

        // The latest successful run is the source for unchanged files' chunks
        // and analysis. Its analysis is reusable only if the analyzer is the same.
        const previousRunResult = await setupClient.query(
            `
            SELECT id, analyzer_version
            FROM analysis_runs
            WHERE repository_id = $1
              AND status = 'succeeded'
            ORDER BY completed_at DESC NULLS LAST, created_at DESC
            LIMIT 1
            `,
            [repositoryId]
        );

        previousRun = previousRunResult.rows[0] ?? null;

        // Outcomes in that snapshot decide which unchanged files can be reused
        // and which must be retried.
        if (previousRun) {
            const outcomeResult = await setupClient.query(
                `
                SELECT repository_file_id, status
                FROM file_analyses
                WHERE analysis_run_id = $1
                `,
                [previousRun.id]
            );

            for (const outcome of outcomeResult.rows) {
                previousOutcomes.set(outcome.repository_file_id, outcome.status);
            }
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
            [repositoryId, tree.commitSha, analyzer.version]
        );

        analysisRunId = analysisRunResult.rows[0].id;

        await setupClient.query('COMMIT');
    } catch (error) {
        try {
            await setupClient.query('ROLLBACK');
        } catch (rollbackError) {
            console.error('Database rollback failed:', describeError(rollbackError));
        }

        throw error;
    } finally {
        setupClient.release();
    }

    reportProgress({ phase: 'run_created', repositoryId, analysisRunId });

    // Files analyzed by another analyzer version must be re-downloaded and
    // re-analyzed rather than having stale analysis copied forward.
    const reusePreviousAnalysis =
        previousRun === null || previousRun.analyzer_version === analyzer.version;

    const decideReuse = (
        existingFile: ExistingFile | undefined,
        blobSha: string
    ): FileReuseDecision => {
        if (
            !reusePreviousAnalysis ||
            !existingFile ||
            existingFile.blob_sha !== blobSha ||
            existingFile.content_sha256 === null
        ) {
            return 'changed';
        }

        // No previous snapshot: keep the original first-ingestion behaviour.
        if (previousRun === null) {
            return 'reuse';
        }

        // Binary and empty files are never analyzed, so they have no outcome.
        if (existingFile.is_binary || Number(existingFile.size_bytes) === 0) {
            return 'reuse';
        }

        const outcome = previousOutcomes.get(existingFile.id);

        if (outcome === 'analyzed' || outcome === 'skipped') {
            return 'reuse';
        }

        return outcome === 'failed' || outcome === 'timed_out' ? 'retry' : 'missing';
    };

    // Decided once per file, so the download loop and every copy-forward step
    // agree on which files come from the previous snapshot.
    const reuseDecisions = new Map(
        tree.files.map((file) => [file.path, decideReuse(existingFiles.get(file.path), file.sha)])
    );
    const isReused = (path: string) => reuseDecisions.get(path) === 'reuse';

    try {
        const preparedFiles: PreparedFile[] = [];
        const analysisSummary: IngestionAnalysisSummary = {
            analyzerVersion: analyzer.version,
            reusedPreviousAnalysis: reusePreviousAnalysis,
            filesRetried: 0,
            filesMissingFromSnapshot: 0,
            filesAnalyzed: 0,
            filesSkippedByAnalyzer: 0,
            filesTimedOut: 0,
            filesFailed: 0,
            symbolsPersisted: 0,
            moduleReferencesPersisted: 0,
            duplicateSymbolsDropped: 0,
            dependencies: {
                referencesConsidered: 0,
                resolved: 0,
                unresolved: 0,
                external: 0,
                selfReferences: 0,
                edgesCreated: 0,
            },
        };

        let filesProcessed = 0;
        let filesDownloaded = 0;
        let filesSkipped = 0;
        let oversizedFiles = 0;
        let binaryFiles = 0;
        let chunksCreated = 0;

        // Download and process only files that have changed.
        for (const [index, file] of tree.files.entries()) {
            reportProgress({
                phase: 'processing_files',
                processed: index,
                total: tree.files.length,
                downloaded: filesDownloaded,
            });

            const language = analyzer.detectLanguage(file.path);

            const decision = reuseDecisions.get(file.path);

            if (decision === 'reuse') {
                filesSkipped++;
                continue;
            }

            if (decision === 'retry') {
                analysisSummary.filesRetried++;
            } else if (decision === 'missing') {
                analysisSummary.filesMissingFromSnapshot++;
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
                    language,
                    analysis: null,
                });

                oversizedFiles++;
                continue;
            }

            const buffer = await getGitHubBlobContent(
                input.owner,
                input.repo,
                file.sha,
                { signal }
            );

            filesDownloaded++;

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
                    language,
                    analysis: null,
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

            // Per-file analysis failures (including an analyzer that throws)
            // are recorded as results, so one bad file cannot fail the run.
            const analysis = processed.content !== null
                ? await analyzeFile(analyzer, file.path, processed.content, language)
                : null;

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
                language,
                analysis,
            });
        }

        reportProgress({
            phase: 'processing_files',
            processed: tree.files.length,
            total: tree.files.length,
            downloaded: filesDownloaded,
        });
        reportProgress({ phase: 'persisting' });

        // Persist processed files and chunks in one transaction.
        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            // Batched writes: one upsert per batch of files and one insert per
            // batch of chunks, instead of one round trip per file and per chunk.
            const fileIds = await upsertRepositoryFiles(client, repositoryId, preparedFiles);
            await insertChunks(
                client,
                analysisRunId,
                preparedFiles.flatMap((file) =>
                    file.chunks.map((chunk) => ({ repositoryFileId: fileIds.get(file.path)!, chunk }))
                )
            );

            for (const file of preparedFiles) {
                if (file.analysis) {
                    const written = await persistFileAnalysis(
                        client,
                        analysisRunId,
                        fileIds.get(file.path)!,
                        file.analysis
                    );

                    recordAnalysisOutcome(analysisSummary, file.analysis.status);
                    analysisSummary.symbolsPersisted += written.symbolsInserted;
                    analysisSummary.moduleReferencesPersisted += written.moduleReferencesInserted;
                    analysisSummary.duplicateSymbolsDropped += written.duplicateSymbolsDropped;
                }
            }

            // Copy chunks and analysis for reused files into this run, both
            // from the one snapshot captured during setup (never a second
            // "latest successful run" lookup), so every successful run is a
            // complete, single-source snapshot without re-downloading files.
            if (previousRun) {
                const reusedFiles = tree.files
                    .filter((file) => isReused(file.path))
                    .map((file) => existingFiles.get(file.path)!);

                // One statement for every reused file (the unique key on
                // file, run and chunk index serves this lookup). The stored
                // search vector is copied too: recomputing it is the slow part.
                if (reusedFiles.length > 0) {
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
                            metadata,
                            search_vector
                        )
                        SELECT
                            c.repository_file_id,
                            $2,
                            c.chunk_index,
                            c.start_line,
                            c.end_line,
                            c.content,
                            c.content_sha256,
                            c.metadata,
                            c.search_vector
                        FROM code_chunks c
                        WHERE c.repository_file_id = ANY($1::uuid[])
                          AND c.analysis_run_id = $3
                        `,
                        [reusedFiles.map((existingFile) => existingFile.id), analysisRunId, previousRun.id]
                    );
                }

                await copyFileAnalysesForward(
                    client,
                    previousRun.id,
                    analysisRunId,
                    reusedFiles.map((existingFile) => existingFile.id)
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

            // Resolve after removals so no edge can target a deleted file.
            reportProgress({ phase: 'resolving_dependencies' });
            analysisSummary.dependencies = await resolveRunDependencies(
                client,
                repositoryId,
                analysisRunId
            );

            const stats = {
                totalFiles: tree.files.length,
                filesProcessed,
                filesSkipped,
                oversizedFiles,
                binaryFiles,
                chunksCreated,
                treeTruncated: tree.truncated,
                analysis: analysisSummary,
            };

            // Only a run that is still `running` may succeed. If restart
            // recovery (or anything else) has already marked it failed, its
            // late results are discarded by rolling back this transaction,
            // so a failed run is never resurrected with a snapshot.
            const succeeded = await client.query(
                `
                UPDATE analysis_runs
                SET
                    status = 'succeeded',
                    completed_at = now(),
                    stats = $2::jsonb
                WHERE id = $1 AND status = 'running'
                `,
                [analysisRunId, JSON.stringify(stats)]
            );

            if (succeeded.rowCount !== 1) {
                throw new Error(
                    `Analysis run ${analysisRunId} is no longer running (it was marked failed, for example by restart recovery); its results were discarded.`
                );
            }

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
                console.error('Database rollback failed:', describeError(rollbackError));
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
            analysis: analysisSummary,
        };
    } catch (error) {
        // Preserve the failed run so indexing errors remain observable. A run
        // already finished (e.g. failed by restart recovery) keeps its status
        // and message.
        try {
            await pool.query(
                `
                UPDATE analysis_runs
                SET
                    status = 'failed',
                    completed_at = now(),
                    error_summary = $2
                WHERE id = $1 AND status = 'running'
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
            console.error('Failed to record indexing failure:', describeError(statusError));
        }

        throw error;
    }
}

/** Rows per file upsert; keeps each statement's parameters modest. */
const FILE_BATCH_SIZE = 500;
/** Chunk rows and characters per insert; chunks carry file content. */
const CHUNK_BATCH_ROWS = 1_000;
const CHUNK_BATCH_CHARACTERS = 4_000_000;

/** Upserts the run's changed files in batches; returns path → file id. */
async function upsertRepositoryFiles(
    client: PoolClient,
    repositoryId: string,
    files: readonly PreparedFile[]
): Promise<Map<string, string>> {
    const ids = new Map<string, string>();

    for (let offset = 0; offset < files.length; offset += FILE_BATCH_SIZE) {
        const batch = files.slice(offset, offset + FILE_BATCH_SIZE);
        const result = await client.query<{ id: string; path: string }>(
            `
            INSERT INTO repository_files (
                repository_id,
                path,
                language,
                size_bytes,
                content_sha256,
                blob_sha,
                is_binary,
                is_ignored,
                indexed_at
            )
            SELECT
                $1, f.path, f.language, f.size_bytes, f.content_sha256, f.blob_sha, f.is_binary, false,
                CASE WHEN f.indexed THEN now() ELSE NULL END
            FROM unnest(
                $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::boolean[], $8::boolean[]
            ) AS f(path, language, size_bytes, content_sha256, blob_sha, is_binary, indexed)
            ON CONFLICT (repository_id, path)
            DO UPDATE SET
                language = EXCLUDED.language,
                size_bytes = EXCLUDED.size_bytes,
                content_sha256 = EXCLUDED.content_sha256,
                blob_sha = EXCLUDED.blob_sha,
                is_binary = EXCLUDED.is_binary,
                indexed_at = EXCLUDED.indexed_at
            RETURNING id, path
            `,
            [
                repositoryId,
                batch.map((file) => file.path),
                batch.map((file) => file.language),
                batch.map((file) => file.sizeBytes),
                batch.map((file) => file.contentSha256),
                batch.map((file) => file.blobSha),
                batch.map((file) => file.isBinary),
                batch.map((file) => file.indexed),
            ]
        );

        for (const row of result.rows) {
            ids.set(row.path, row.id);
        }
    }

    if (ids.size !== files.length) {
        throw new Error(`Expected ${files.length} repository file rows but wrote ${ids.size}.`);
    }

    return ids;
}

/** Inserts chunks in batches bounded by row count and total characters. */
async function insertChunks(
    client: PoolClient,
    analysisRunId: string,
    rows: readonly { repositoryFileId: string; chunk: PreparedFile['chunks'][number] }[]
): Promise<void> {
    let batch: typeof rows[number][] = [];
    let characters = 0;

    const flush = async () => {
        if (batch.length === 0) return;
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
            SELECT c.repository_file_id, $1, c.chunk_index, c.start_line, c.end_line, c.content, c.content_sha256
            FROM unnest($2::uuid[], $3::int[], $4::int[], $5::int[], $6::text[], $7::text[])
                AS c(repository_file_id, chunk_index, start_line, end_line, content, content_sha256)
            `,
            [
                analysisRunId,
                batch.map((row) => row.repositoryFileId),
                batch.map((row) => row.chunk.chunkIndex),
                batch.map((row) => row.chunk.startLine),
                batch.map((row) => row.chunk.endLine),
                batch.map((row) => row.chunk.content),
                batch.map((row) => row.chunk.contentSha256),
            ]
        );
        batch = [];
        characters = 0;
    };

    for (const row of rows) {
        if (batch.length >= CHUNK_BATCH_ROWS || (batch.length > 0 && characters + row.chunk.content.length > CHUNK_BATCH_CHARACTERS)) {
            await flush();
        }
        batch.push(row);
        characters += row.chunk.content.length;
    }

    await flush();
}

/**
 * Analyzers report per-file problems as results; this also contains an
 * analyzer that throws, so it is recorded as that file's failure instead of
 * failing every other file in the run.
 */
async function analyzeFile(
    analyzer: SourceAnalyzer,
    path: string,
    content: string,
    language: LanguageId | null
): Promise<AnalysisResult> {
    try {
        return await analyzer.analyze({ path, content });
    } catch (error) {
        return {
            status: 'failed',
            language,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

function recordAnalysisOutcome(
    summary: IngestionAnalysisSummary,
    status: AnalysisResult['status']
): void {
    if (status === 'analyzed') {
        summary.filesAnalyzed++;
    } else if (status === 'skipped') {
        summary.filesSkippedByAnalyzer++;
    } else if (status === 'timed_out') {
        summary.filesTimedOut++;
    } else {
        summary.filesFailed++;
    }
}
