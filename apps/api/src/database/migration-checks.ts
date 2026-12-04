/**
 * Schema checks that must all pass before `migrate adopt` records a
 * migration as already applied. Each migration is checked for its own
 * effects (types and their labels, tables, columns and nullability,
 * constraints, indexes, functions, triggers), not just for a few tables, so
 * a partly migrated or hand-altered database is refused.
 *
 * Every check is a SQL boolean expression evaluated against the
 * connection's current schema. Object names here are constants.
 *
 * A new migration needs its own entry only if databases may have to adopt
 * it; otherwise it is applied with `migrate up` and needs none.
 */

export interface AdoptionCheck {
    description: string;
    sql: string;
}

const q = (value: string) => `'${value.replaceAll("'", "''")}'`;

const table = (name: string): AdoptionCheck => ({
    description: `table ${name} exists`,
    sql: `EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relname = ${q(name)} AND c.relkind = 'r')`,
});

const column = (tableName: string, name: string, options: { type?: string; nullable?: boolean } = {}): AdoptionCheck => ({
    description:
        `column ${tableName}.${name} exists` +
        (options.type ? ` with type ${options.type}` : '') +
        (options.nullable === undefined ? '' : options.nullable ? ' and allows NULL' : ' and is NOT NULL'),
    sql:
        `EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${q(tableName)} AND column_name = ${q(name)}` +
        (options.type ? ` AND udt_name = ${q(options.type)}` : '') +
        (options.nullable === undefined ? '' : ` AND is_nullable = ${q(options.nullable ? 'YES' : 'NO')}`) +
        ')',
});

const enumType = (name: string, labels: string[]): AdoptionCheck => ({
    description: `enum ${name} has labels (${labels.join(', ')})`,
    sql:
        `(SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace ` +
        `WHERE n.nspname = current_schema() AND t.typname = ${q(name)}) IS NOT DISTINCT FROM ARRAY[${labels.map(q).join(', ')}]::text[]`,
});

const constraint = (tableName: string, name: string, present = true): AdoptionCheck => ({
    description: `constraint ${name} on ${tableName} ${present ? 'exists' : 'does not exist'}`,
    sql:
        `${present ? '' : 'NOT '}EXISTS (SELECT 1 FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace ` +
        `WHERE n.nspname = current_schema() AND c.relname = ${q(tableName)} AND k.conname = ${q(name)})`,
});

const index = (tableName: string, name: string): AdoptionCheck => ({
    description: `index ${name} on ${tableName} exists`,
    sql: `EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ${q(tableName)} AND indexname = ${q(name)})`,
});

const fn = (name: string, returns: string, volatility?: 'i' | 's' | 'v'): AdoptionCheck => ({
    description: `function ${name} returns ${returns}${volatility === 'i' ? ' and is IMMUTABLE' : ''}`,
    sql:
        `EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = current_schema() AND p.proname = ${q(name)} ` +
        `AND p.prorettype = ${q(returns)}::regtype${volatility ? ` AND p.provolatile = ${q(volatility)}` : ''})`,
});

const trigger = (tableName: string, name: string, functionName: string): AdoptionCheck => ({
    description: `trigger ${name} on ${tableName} is enabled and calls ${functionName}()`,
    sql:
        `EXISTS (SELECT 1 FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = g.tgfoid ` +
        `WHERE n.nspname = current_schema() AND c.relname = ${q(tableName)} AND g.tgname = ${q(name)} AND NOT g.tgisinternal AND g.tgenabled <> 'D' AND p.proname = ${q(functionName)})`,
});

const extension = (name: string): AdoptionCheck => ({
    description: `extension ${name} is installed`,
    sql: `EXISTS (SELECT 1 FROM pg_extension WHERE extname = ${q(name)})`,
});

const tables001 = ['users', 'github_accounts', 'repositories', 'repository_files', 'analysis_runs', 'symbols', 'dependency_edges', 'code_chunks', 'conversations', 'messages'];

export const ADOPTION_CHECKS: Record<string, readonly AdoptionCheck[]> = {
    '001': [
        extension('pgcrypto'),
        enumType('repository_visibility', ['public', 'private', 'internal']),
        enumType('indexing_status', ['pending', 'queued', 'indexing', 'ready', 'failed']),
        enumType('analysis_status', ['queued', 'running', 'succeeded', 'failed', 'cancelled']),
        enumType('symbol_kind', ['function', 'class', 'interface', 'type', 'variable', 'method', 'enum', 'module', 'unknown']),
        enumType('edge_kind', ['imports', 'calls', 'extends', 'implements', 'references', 'contains']),
        ...tables001.map(table),
        index('repositories', 'repositories_owner_idx'),
        index('repository_files', 'repository_files_repo_idx'),
        index('analysis_runs', 'analysis_runs_repo_created_idx'),
        index('symbols', 'symbols_file_idx'),
        index('dependency_edges', 'dependency_edges_run_idx'),
        index('dependency_edges', 'dependency_edges_source_idx'),
        index('dependency_edges', 'dependency_edges_target_idx'),
        index('code_chunks', 'code_chunks_file_idx'),
        index('conversations', 'conversations_user_repo_idx'),
        index('messages', 'messages_conversation_created_idx'),
    ],
    '002': [column('repository_files', 'content_sha256', { nullable: true })],
    '003': [
        enumType('symbol_export_type', ['none', 'named', 'default']),
        enumType('module_reference_kind', ['import', 'export', 'reexport', 'export_all', 'dynamic_import', 'require']),
        enumType('module_resolution', ['resolved', 'unresolved', 'external']),
        enumType('file_analysis_status', ['analyzed', 'skipped', 'timed_out', 'failed']),
        column('symbols', 'analysis_run_id', { nullable: false }),
        column('symbols', 'name'),
        column('symbols', 'start_column', { type: 'int4', nullable: false }),
        column('symbols', 'end_column', { type: 'int4', nullable: false }),
        column('symbols', 'export_type', { type: 'symbol_export_type', nullable: false }),
        column('symbols', 'modifiers', { type: '_text', nullable: false }),
        constraint('symbols', 'symbols_repository_file_id_qualified_name_start_line_analys_key', false),
        constraint('symbols', 'symbols_run_file_position_key'),
        index('symbols', 'symbols_run_qualified_name_idx'),
        table('module_references'),
        index('module_references', 'module_references_file_idx'),
        index('module_references', 'module_references_run_target_idx'),
        table('file_analyses'),
        index('file_analyses', 'file_analyses_file_idx'),
        index('dependency_edges', 'dependency_edges_run_file_pair_key'),
    ],
    '004': [
        enumType('ingestion_job_status', ['queued', 'running', 'succeeded', 'failed']),
        table('ingestion_jobs'),
        column('ingestion_jobs', 'status', { type: 'ingestion_job_status', nullable: false }),
        index('ingestion_jobs', 'ingestion_jobs_one_active_per_repository'),
        index('ingestion_jobs', 'ingestion_jobs_status_created_idx'),
        index('ingestion_jobs', 'ingestion_jobs_owner_created_idx'),
        index('ingestion_jobs', 'ingestion_jobs_repository_idx'),
    ],
    '005': [
        column('messages', 'analysis_run_id', { type: 'uuid', nullable: true }),
        column('messages', 'status', { type: 'text', nullable: false }),
        column('messages', 'error_code', { type: 'text', nullable: true }),
        column('messages', 'completed_at', { type: 'timestamptz', nullable: true }),
        constraint('messages', 'messages_status_check'),
        constraint('messages', 'messages_assistant_run_check'),
        constraint('messages', 'messages_error_code_check'),
        index('messages', 'messages_one_streaming_per_conversation'),
        index('messages', 'messages_analysis_run_idx'),
        index('conversations', 'conversations_repository_updated_idx'),
        table('message_citations'),
        index('message_citations', 'message_citations_run_idx'),
    ],
    '006': [
        fn('code_chunk_search_vector', 'tsvector', 'i'),
        column('code_chunks', 'search_vector', { type: 'tsvector', nullable: false }),
        fn('code_chunks_fill_search_vector', 'trigger'),
        trigger('code_chunks', 'code_chunks_fill_search_vector', 'code_chunks_fill_search_vector'),
        index('code_chunks', 'code_chunks_analysis_run_idx'),
    ],
};
