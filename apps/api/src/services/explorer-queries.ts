
import type { PoolClient } from 'pg';
import { HttpError } from '../http/errors.js';
import { getLatestSucceededRun } from './code-intelligence-queries.js';
import { assertCursorSnapshot, decodeCursor, encodeCursor, escapeLikePattern } from './explorer-paths.js';
import { reconstructSource } from './source-content.js';

/**
 * Repository explorer reads. Every function takes a client inside one
 * read snapshot (see database/read-snapshot.ts) and serves data from the
 * repository's latest successful analysis run only — never a mix of runs.
 *
 * `repository_files` is not run-scoped, but within one snapshot it matches
 * the latest successful run's file set: ingestion updates both in the same
 * commit. Rows left over from a truncated GitHub tree have no content in
 * the run and are reported as `not_in_snapshot`.
 */

export interface Snapshot {
    runId: string;
    commitSha: string;
    completedAt: Date | null;
    analyzerVersion: string;
    /** GitHub truncated the run's tree, so files may be missing from the snapshot. */
    treeTruncated: boolean;
}

export interface ExplorerContext {
    repositoryId: string;
    snapshot: Snapshot;
}

export type FileStatus =
    | 'analyzed'
    | 'skipped'
    | 'timed_out'
    | 'failed'
    | 'binary'
    | 'empty'
    | 'oversized'
    | 'unanalyzed'
    | 'not_in_snapshot';

const NO_CONTENT_STATUSES: ReadonlySet<FileStatus> = new Set(['binary', 'oversized', 'not_in_snapshot']);

/** Resolves the owner's repository and its latest successful run, or throws 404. */
export async function resolveExplorerContext(
    db: PoolClient,
    repositoryId: string,
    ownerUserId: string
): Promise<ExplorerContext> {
    const repository = await db.query('SELECT id FROM repositories WHERE id = $1 AND owner_user_id = $2', [
        repositoryId,
        ownerUserId,
    ]);

    if (repository.rows.length === 0) {
        throw new HttpError(404, 'repository_not_found', 'Repository not found.');
    }

    const run = await getLatestSucceededRun(db, repositoryId);

    if (!run) {
        const latest = await db.query(
            'SELECT status FROM analysis_runs WHERE repository_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
            [repositoryId]
        );

        throw new HttpError(404, 'not_analyzed', 'This repository has no successful analysis yet.', {
            latestRunStatus: latest.rows[0]?.status ?? null,
        });
    }

    return {
        repositoryId,
        snapshot: {
            runId: run.id,
            commitSha: run.commitSha,
            completedAt: run.completedAt,
            analyzerVersion: run.analyzerVersion,
            treeTruncated: run.stats?.treeTruncated === true,
        },
    };
}

export interface FileStateRow {
    is_binary: boolean;
    size_bytes: string | number;
    content_sha256: string | null;
    analysis_status: string | null;
    has_chunks: boolean;
}

export function classifyFile(row: FileStateRow): FileStatus {
    if (row.is_binary) return 'binary';
    if (Number(row.size_bytes) === 0) return 'empty';
    if (row.content_sha256 === null) return 'oversized';
    if (row.analysis_status) return row.analysis_status as FileStatus;
    return row.has_chunks ? 'unanalyzed' : 'not_in_snapshot';
}

// ---- directory listing ------------------------------------------------------

export interface DirectoryEntry {
    type: 'directory' | 'file';
    name: string;
    path: string;
    fileCount?: number;
    language?: string | null;
    sizeBytes?: number;
    status?: FileStatus;
}

/**
 * One level of a directory, directories first, then files, each ordered by
 * name in the "C" collation (stable, locale-independent). Keyset-paginated
 * by (type, name); a directory's `fileCount` counts every file beneath it.
 */
export async function listDirectory(
    db: PoolClient,
    context: ExplorerContext,
    path: string,
    options: { limit: number; cursor?: string }
): Promise<{ path: string; entries: DirectoryEntry[]; nextCursor: string | null }> {
    let after: [boolean, string] | null = null;

    if (options.cursor) {
        const cursor = decodeCursor(options.cursor);
        assertCursorSnapshot(cursor.runId, context.snapshot.runId);
        const [isDirectory, name] = cursor.position;

        if (typeof isDirectory !== 'boolean' || typeof name !== 'string') {
            throw new HttpError(400, 'invalid_cursor', 'The pagination cursor is invalid.');
        }
        after = [isDirectory, name];
    }

    const prefix = path === '' ? '' : `${path}/`;
    const result = await db.query(
        `
        WITH scoped AS (
            SELECT rf.id, substr(rf.path, char_length($2) + 1) AS rest
            FROM repository_files rf
            WHERE rf.repository_id = $1 AND starts_with(rf.path, $2)
        ),
        entries AS (
            SELECT
                strpos(rest, '/') > 0 AS is_directory,
                split_part(rest, '/', 1) AS name,
                count(*)::int AS file_count,
                (array_agg(id))[1] AS file_id
            FROM scoped
            GROUP BY 1, 2
        )
        SELECT
            e.is_directory, e.name, e.file_count,
            rf.language, rf.size_bytes, rf.is_binary, rf.content_sha256,
            fa.status AS analysis_status,
            EXISTS (
                SELECT 1 FROM code_chunks c
                WHERE c.repository_file_id = rf.id AND c.analysis_run_id = $3
            ) AS has_chunks
        FROM entries e
        LEFT JOIN repository_files rf ON NOT e.is_directory AND rf.id = e.file_id
        LEFT JOIN file_analyses fa ON fa.repository_file_id = rf.id AND fa.analysis_run_id = $3
        WHERE $4::boolean IS NULL
           OR (NOT e.is_directory, e.name COLLATE "C") > (NOT $4::boolean, $5::text COLLATE "C")
        ORDER BY NOT e.is_directory, e.name COLLATE "C"
        LIMIT $6
        `,
        [context.repositoryId, prefix, context.snapshot.runId, after?.[0] ?? null, after?.[1] ?? null, options.limit + 1]
    );

    if (result.rows.length === 0 && path !== '' && !after) {
        throw new HttpError(404, 'path_not_found', 'Directory not found in this snapshot.');
    }

    const rows = result.rows.slice(0, options.limit);
    const entries: DirectoryEntry[] = rows.map((row) =>
        row.is_directory
            ? { type: 'directory', name: row.name, path: prefix + row.name, fileCount: row.file_count }
            : {
                  type: 'file',
                  name: row.name,
                  path: prefix + row.name,
                  language: row.language,
                  sizeBytes: Number(row.size_bytes),
                  status: classifyFile(row),
              }
    );
    const last = rows.at(-1);

    return {
        path,
        entries,
        nextCursor:
            result.rows.length > options.limit && last
                ? encodeCursor(context.snapshot.runId, [last.is_directory, last.name])
                : null,
    };
}

// ---- file detail ------------------------------------------------------------

export interface FileRow extends FileStateRow {
    id: string;
    path: string;
    language: string | null;
}

export async function getFileRow(db: PoolClient, context: ExplorerContext, path: string): Promise<FileRow> {
    const result = await db.query(
        `
        SELECT
            rf.id, rf.path, rf.language, rf.size_bytes, rf.is_binary, rf.content_sha256,
            fa.status AS analysis_status,
            EXISTS (
                SELECT 1 FROM code_chunks c
                WHERE c.repository_file_id = rf.id AND c.analysis_run_id = $3
            ) AS has_chunks
        FROM repository_files rf
        LEFT JOIN file_analyses fa ON fa.repository_file_id = rf.id AND fa.analysis_run_id = $3
        WHERE rf.repository_id = $1 AND rf.path = $2
        `,
        [context.repositoryId, path, context.snapshot.runId]
    );

    if (!result.rows[0]) {
        throw new HttpError(404, 'file_not_found', 'File not found in this snapshot.');
    }

    return result.rows[0];
}

export async function getFileDetail(db: PoolClient, context: ExplorerContext, path: string) {
    const file = await getFileRow(db, context, path);
    const runId = context.snapshot.runId;
    const status = classifyFile(file);

    const analysis = await db.query(
        `
        SELECT status, language, skip_reason, error_message, symbol_count, module_reference_count, diagnostics
        FROM file_analyses WHERE analysis_run_id = $1 AND repository_file_id = $2
        `,
        [runId, file.id]
    );

    const symbols = await db.query(
        `
        SELECT name, qualified_name, kind, start_line, end_line, start_column, end_column,
               signature, export_type, modifiers
        FROM symbols
        WHERE analysis_run_id = $1 AND repository_file_id = $2
        ORDER BY start_line, start_column, qualified_name COLLATE "C"
        `,
        [runId, file.id]
    );

    const references = await db.query(
        `
        SELECT mr.ordinal, mr.kind, mr.specifier, mr.bindings, mr.is_type_only,
               mr.start_line, mr.end_line, mr.resolution, target.path AS resolved_path
        FROM module_references mr
        LEFT JOIN repository_files target ON target.id = mr.resolved_file_id
        WHERE mr.analysis_run_id = $1 AND mr.repository_file_id = $2
        ORDER BY mr.ordinal
        `,
        [runId, file.id]
    );

    const dependencies = await db.query(
        `
        SELECT
            (SELECT count(*)::int FROM dependency_edges
              WHERE analysis_run_id = $1 AND target_file_id = $2) AS incoming,
            (SELECT count(*)::int FROM dependency_edges
              WHERE analysis_run_id = $1 AND source_file_id = $2) AS outgoing,
            (SELECT count(*)::int FROM module_references
              WHERE analysis_run_id = $1 AND repository_file_id = $2 AND resolution = 'unresolved') AS unresolved,
            (SELECT count(*)::int FROM module_references
              WHERE analysis_run_id = $1 AND repository_file_id = $2 AND resolution = 'external') AS external
        `,
        [runId, file.id]
    );

    const outcome = analysis.rows[0];

    return {
        file: {
            path: file.path,
            language: file.language,
            sizeBytes: Number(file.size_bytes),
            status,
            contentAvailable: !NO_CONTENT_STATUSES.has(status),
        },
        analysis: outcome
            ? {
                  status: outcome.status,
                  language: outcome.language,
                  skipReason: outcome.skip_reason,
                  errorMessage: outcome.error_message,
                  symbolCount: outcome.symbol_count,
                  moduleReferenceCount: outcome.module_reference_count,
                  diagnostics: outcome.diagnostics,
              }
            : null,
        symbols: symbols.rows.map((row) => ({
            name: row.name,
            qualifiedName: row.qualified_name,
            kind: row.kind,
            startLine: row.start_line,
            endLine: row.end_line,
            startColumn: row.start_column,
            endColumn: row.end_column,
            signature: row.signature,
            exportType: row.export_type,
            modifiers: row.modifiers,
        })),
        moduleReferences: references.rows.map((row) => ({
            ordinal: row.ordinal,
            kind: row.kind,
            specifier: row.specifier,
            bindings: row.bindings,
            isTypeOnly: row.is_type_only,
            startLine: row.start_line,
            endLine: row.end_line,
            resolution: row.resolution,
            resolvedPath: row.resolved_path,
        })),
        dependencies: dependencies.rows[0] as { incoming: number; outgoing: number; unresolved: number; external: number },
    };
}

// ---- file content -----------------------------------------------------------

export async function getFileContent(
    db: PoolClient,
    context: ExplorerContext,
    path: string,
    log: Pick<Console, 'error'> = console
) {
    const file = await getFileRow(db, context, path);
    const status = classifyFile(file);
    const sizeBytes = Number(file.size_bytes);

    if (status === 'empty') {
        return { path: file.path, content: '', sizeBytes: 0, lineCount: 0 };
    }

    if (NO_CONTENT_STATUSES.has(status)) {
        throw new HttpError(409, 'content_unavailable', 'This file has no stored content.', { reason: status });
    }

    const chunks = await db.query(
        `
        SELECT chunk_index, content FROM code_chunks
        WHERE repository_file_id = $1 AND analysis_run_id = $2
        ORDER BY chunk_index
        `,
        [file.id, context.snapshot.runId]
    );

    const rebuilt = reconstructSource(
        chunks.rows.map((row) => ({ chunkIndex: row.chunk_index, content: row.content })),
        { sha256: file.content_sha256!, sizeBytes }
    );

    if (!rebuilt.ok) {
        log.error(
            `Stored content for ${context.repositoryId}:${file.path} in run ${context.snapshot.runId} failed verification: ${rebuilt.problem}`
        );
        throw new HttpError(500, 'content_integrity_error', 'The stored content for this file could not be verified.');
    }

    return { path: file.path, content: rebuilt.content, sizeBytes, lineCount: rebuilt.lineCount };
}

// ---- symbol search ----------------------------------------------------------

/**
 * Case-insensitive substring search over qualified names in the snapshot.
 * Ordered by (qualified_name, path, start_line, start_column) in the "C"
 * collation — unique within a run (the symbols unique key plus unique
 * paths) — so keyset pagination never skips or repeats a symbol.
 */
export async function searchSymbols(
    db: PoolClient,
    context: ExplorerContext,
    options: { query: string; kind?: string; limit: number; cursor?: string }
) {
    const conditions = ['s.analysis_run_id = $1'];
    const parameters: unknown[] = [context.snapshot.runId];

    if (options.query) {
        parameters.push(`%${escapeLikePattern(options.query)}%`);
        conditions.push(`s.qualified_name ILIKE $${parameters.length} ESCAPE '\\'`);
    }

    if (options.kind) {
        parameters.push(options.kind);
        conditions.push(`s.kind = $${parameters.length}::symbol_kind`);
    }

    if (options.cursor) {
        const cursor = decodeCursor(options.cursor);
        assertCursorSnapshot(cursor.runId, context.snapshot.runId);
        const [qualifiedName, path, line, column] = cursor.position;

        if (
            typeof qualifiedName !== 'string' ||
            typeof path !== 'string' ||
            !Number.isInteger(line) ||
            !Number.isInteger(column)
        ) {
            throw new HttpError(400, 'invalid_cursor', 'The pagination cursor is invalid.');
        }

        parameters.push(qualifiedName, path, line, column);
        const at = parameters.length - 3;
        conditions.push(
            `(s.qualified_name COLLATE "C", rf.path COLLATE "C", s.start_line, s.start_column) > ` +
                `($${at}::text COLLATE "C", $${at + 1}::text COLLATE "C", $${at + 2}::int, $${at + 3}::int)`
        );
    }

    parameters.push(options.limit + 1);

    const result = await db.query(
        `
        SELECT s.name, s.qualified_name, s.kind, s.start_line, s.end_line, s.start_column,
               s.signature, s.export_type, rf.path
        FROM symbols s
        JOIN repository_files rf ON rf.id = s.repository_file_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY s.qualified_name COLLATE "C", rf.path COLLATE "C", s.start_line, s.start_column
        LIMIT $${parameters.length}
        `,
        parameters
    );

    const rows = result.rows.slice(0, options.limit);
    const last = rows.at(-1);

    return {
        symbols: rows.map((row) => ({
            path: row.path,
            name: row.name,
            qualifiedName: row.qualified_name,
            kind: row.kind,
            startLine: row.start_line,
            endLine: row.end_line,
            signature: row.signature,
            exportType: row.export_type,
        })),
        nextCursor:
            result.rows.length > options.limit && last
                ? encodeCursor(context.snapshot.runId, [last.qualified_name, last.path, last.start_line, last.start_column])
                : null,
    };
}
