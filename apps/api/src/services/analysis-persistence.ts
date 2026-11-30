
import type { PoolClient } from 'pg';
import type { AnalysisResult, ExtractedSymbol } from '../analysis/index.js';

export interface FileAnalysisWriteResult {
    symbolsInserted: number;
    moduleReferencesInserted: number;
    /** Symbols dropped because another symbol had the same unique key. */
    duplicateSymbolsDropped: number;
}

/**
 * Writes one file's analysis outcome for an analysis run: a `file_analyses`
 * row and, for analyzed files, its symbols and module references.
 *
 * Must run inside the caller's transaction. Each table is written with a
 * single parameterised statement.
 */
export async function persistFileAnalysis(
    client: PoolClient,
    analysisRunId: string,
    repositoryFileId: string,
    result: AnalysisResult
): Promise<FileAnalysisWriteResult> {
    const symbols = result.status === 'analyzed' ? uniqueSymbols(result.analysis.symbols) : { kept: [], dropped: 0 };
    const moduleReferences = result.status === 'analyzed' ? result.analysis.moduleReferences : [];

    await client.query(
        `
        INSERT INTO file_analyses (
            analysis_run_id,
            repository_file_id,
            status,
            language,
            skip_reason,
            error_message,
            symbol_count,
            module_reference_count,
            diagnostics
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
        `,
        [
            analysisRunId,
            repositoryFileId,
            result.status,
            result.status === 'analyzed' ? result.analysis.language : result.language,
            result.status === 'skipped' ? result.reason : null,
            result.status === 'failed' ? result.error : null,
            symbols.kept.length,
            moduleReferences.length,
            JSON.stringify(diagnosticsFor(result)),
        ]
    );

    if (symbols.kept.length > 0) {
        await client.query(
            `
            INSERT INTO symbols (
                repository_file_id,
                analysis_run_id,
                name,
                qualified_name,
                kind,
                start_line,
                end_line,
                start_column,
                end_column,
                signature,
                export_type,
                modifiers
            )
            SELECT
                $1,
                $2,
                s.name,
                s.qualified_name,
                s.kind::symbol_kind,
                s.start_line,
                s.end_line,
                s.start_column,
                s.end_column,
                s.signature,
                s.export_type::symbol_export_type,
                ARRAY(SELECT jsonb_array_elements_text(s.modifiers))
            FROM jsonb_to_recordset($3::jsonb) AS s(
                name text,
                qualified_name text,
                kind text,
                start_line integer,
                end_line integer,
                start_column integer,
                end_column integer,
                signature text,
                export_type text,
                modifiers jsonb
            )
            `,
            [
                repositoryFileId,
                analysisRunId,
                JSON.stringify(
                    symbols.kept.map((symbol) => ({
                        name: symbol.name,
                        qualified_name: symbol.qualifiedName,
                        kind: symbol.kind,
                        start_line: symbol.range.startLine,
                        end_line: symbol.range.endLine,
                        start_column: symbol.range.startColumn,
                        end_column: symbol.range.endColumn,
                        signature: symbol.signature,
                        export_type: symbol.exportType,
                        modifiers: symbol.modifiers,
                    }))
                ),
            ]
        );
    }

    if (moduleReferences.length > 0) {
        await client.query(
            `
            INSERT INTO module_references (
                analysis_run_id,
                repository_file_id,
                ordinal,
                kind,
                specifier,
                bindings,
                is_type_only,
                start_line,
                end_line,
                start_column,
                end_column
            )
            SELECT
                $1,
                $2,
                r.ordinal,
                r.kind::module_reference_kind,
                r.specifier,
                r.bindings,
                r.is_type_only,
                r.start_line,
                r.end_line,
                r.start_column,
                r.end_column
            FROM jsonb_to_recordset($3::jsonb) AS r(
                ordinal integer,
                kind text,
                specifier text,
                bindings jsonb,
                is_type_only boolean,
                start_line integer,
                end_line integer,
                start_column integer,
                end_column integer
            )
            `,
            [
                analysisRunId,
                repositoryFileId,
                JSON.stringify(
                    moduleReferences.map((reference, ordinal) => ({
                        ordinal,
                        kind: reference.kind,
                        specifier: reference.specifier,
                        bindings: reference.bindings,
                        is_type_only: reference.isTypeOnly,
                        start_line: reference.range.startLine,
                        end_line: reference.range.endLine,
                        start_column: reference.range.startColumn,
                        end_column: reference.range.endColumn,
                    }))
                ),
            ]
        );
    }

    return {
        symbolsInserted: symbols.kept.length,
        moduleReferencesInserted: moduleReferences.length,
        duplicateSymbolsDropped: symbols.dropped,
    };
}

/**
 * Copies the analysis of unchanged files from a previous run into the new
 * run, so every successful run is a complete snapshot (mirroring how code
 * chunks are carried forward). Resolution columns are not copied: they are
 * recomputed for the whole run, because the repository's file set may have
 * changed even when these files did not.
 */
export async function copyFileAnalysesForward(
    client: PoolClient,
    previousRunId: string,
    analysisRunId: string,
    repositoryFileIds: readonly string[]
): Promise<void> {
    if (repositoryFileIds.length === 0) {
        return;
    }

    const parameters = [previousRunId, analysisRunId, repositoryFileIds];

    await client.query(
        `
        INSERT INTO file_analyses (
            analysis_run_id, repository_file_id, status, language, skip_reason,
            error_message, symbol_count, module_reference_count, diagnostics
        )
        SELECT
            $2, repository_file_id, status, language, skip_reason,
            error_message, symbol_count, module_reference_count, diagnostics
        FROM file_analyses
        WHERE analysis_run_id = $1 AND repository_file_id = ANY($3::uuid[])
        `,
        parameters
    );

    await client.query(
        `
        INSERT INTO symbols (
            repository_file_id, analysis_run_id, name, qualified_name, kind,
            start_line, end_line, start_column, end_column, signature,
            export_type, modifiers
        )
        SELECT
            repository_file_id, $2, name, qualified_name, kind,
            start_line, end_line, start_column, end_column, signature,
            export_type, modifiers
        FROM symbols
        WHERE analysis_run_id = $1 AND repository_file_id = ANY($3::uuid[])
        `,
        parameters
    );

    await client.query(
        `
        INSERT INTO module_references (
            analysis_run_id, repository_file_id, ordinal, kind, specifier,
            bindings, is_type_only, start_line, end_line, start_column, end_column
        )
        SELECT
            $2, repository_file_id, ordinal, kind, specifier,
            bindings, is_type_only, start_line, end_line, start_column, end_column
        FROM module_references
        WHERE analysis_run_id = $1 AND repository_file_id = ANY($3::uuid[])
        `,
        parameters
    );
}

function diagnosticsFor(result: AnalysisResult): Record<string, unknown> {
    if (result.status === 'analyzed') {
        return { ...result.analysis.diagnostics };
    }

    if (result.status === 'timed_out') {
        return { parseMs: result.parseMs };
    }

    return {};
}

/**
 * Drops symbols that would violate the database's unique key
 * (qualified name + start position) and counts them, so one unexpected
 * duplicate cannot abort an entire repository run.
 */
function uniqueSymbols(symbols: readonly ExtractedSymbol[]): {
    kept: ExtractedSymbol[];
    dropped: number;
} {
    const seen = new Set<string>();
    const kept: ExtractedSymbol[] = [];

    for (const symbol of symbols) {
        const key = `${symbol.qualifiedName}\u0000${symbol.range.startLine}\u0000${symbol.range.startColumn}`;

        if (!seen.has(key)) {
            seen.add(key);
            kept.push(symbol);
        }
    }

    return { kept, dropped: symbols.length - kept.length };
}
