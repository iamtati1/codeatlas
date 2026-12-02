import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { corpora } from './corpus.mts';
import { createTestSchema, serve, mutate, timedIngest, lexical, normalizeQuestion, stats, SP, PROPOSALS } from './common.mts';

const DOCS = PROPOSALS;
const FORWARD = readFileSync(`${DOCS}/006_code_chunk_search_vector.sql`, 'utf8');
const DOWN = readFileSync(`${DOCS}/006_code_chunk_search_vector.down.sql`, 'utf8');
const OUT = `${SP}/verify-results.txt`;
writeFileSync(OUT, '');
const log = (...a: unknown[]) => { const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); console.log(line); appendFileSync(OUT, line + '\n'); };
const REPS = Number(process.env.REPS ?? 25);

/** Splits a script into statements, keeping $$-quoted bodies intact; drops comment-only pieces. */
function statements(sql: string) {
    const out: string[] = []; let cur = ''; let inDollar = false;
    for (const line of sql.split('\n')) {
        if (line.trim().startsWith('--') && !inDollar) continue;
        cur += line + '\n';
        if ((line.match(/\$\$/g) ?? []).length % 2 === 1) inDollar = !inDollar;
        if (!inDollar && line.trimEnd().endsWith(';')) { out.push(cur.trim()); cur = ''; }
    }
    return out.filter(Boolean);
}

const QUESTIONS: [string, string][] = [
    ['typical', 'How does authentication work?'], ['typical', 'How are failed HTTP requests retried?'], ['typical', 'How is pagination implemented?'],
    ['common', 'Where is the function that returns the value?'], ['common', 'What does this module export?'],
    ['rare-identifier', 'Where is safeParse defined?'], ['rare-identifier', 'What calls createGitHubClient?'], ['rare-identifier', 'Where is paginateRest used?'],
    ['few-matches', 'How does the throttling plugin handle secondary rate limits?'],
    ['many-matches', 'Where are types and interfaces declared?'], ['many-matches', 'How are errors thrown?'],
    ['no-matches', 'Where is quuxfrobnicate implemented?'], ['no-matches', 'Is zzqvx used?'],
];

async function proposed(db: any, runId: string, terms: readonly string[], limit = 40) {
    const query = lexical.orQuery(terms);
    if (!query) return [];
    const result = await db.query(`
        SELECT c.repository_file_id, rf.path, c.chunk_index, c.start_line, c.end_line, ts_rank_cd(c.search_vector, q.q) AS rank
        FROM code_chunks c
        JOIN repository_files rf ON rf.id = c.repository_file_id
        JOIN file_analyses fa ON fa.repository_file_id = c.repository_file_id AND fa.analysis_run_id = c.analysis_run_id AND fa.status = 'analyzed'
        CROSS JOIN (SELECT to_tsquery('simple', $2) AS q) q
        WHERE c.analysis_run_id = $1 AND NOT ${lexical.GENERATED_PATH_SQL} AND c.search_vector @@ q.q
        ORDER BY rank DESC, rf.path COLLATE "C", c.chunk_index
        LIMIT $3`, [runId, query, limit]);
    return result.rows.map((row: any) => ({ fileId: row.repository_file_id, path: row.path, chunkIndex: row.chunk_index, startLine: row.start_line, endLine: row.end_line, rank: Number(row.rank) }));
}

const schema = await createTestSchema();
const c = await schema.pool.connect();
const shape = async () => (await c.query(`
    SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'code_chunks' AND column_name = 'search_vector')::int AS column,
           (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = current_schema() AND p.proname IN ('code_chunk_search_vector', 'code_chunks_fill_search_vector'))::int AS functions,
           (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'code_chunks'::regclass AND NOT t.tgisinternal)::int AS triggers,
           (SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'code_chunks_analysis_run_idx')::int AS run_index`)).rows[0];
try {
    const user = (await c.query(`INSERT INTO users (email) VALUES ('bench@example.test') RETURNING id`)).rows[0].id;
    const repos = corpora();
    for (const [name, files] of Object.entries(repos)) { serve(name, files); await timedIngest(schema.pool, user, name); }
    serve('octokit-zod', mutate(repos['octokit-zod'], 1)); await timedIngest(schema.pool, user, 'octokit-zod');
    await c.query('ANALYZE');
    const runs = (await c.query(`SELECT DISTINCT ON (r.full_name) r.full_name, ar.id FROM analysis_runs ar JOIN repositories r ON r.id = ar.repository_id WHERE ar.status = 'succeeded' ORDER BY r.full_name, ar.completed_at DESC`)).rows;
    const chunks = (await c.query('SELECT count(*)::int AS n FROM code_chunks')).rows[0].n;
    const q = QUESTIONS.map(([category, question]) => ({ category, question, terms: normalizeQuestion(question).terms as string[] }));

    const before = new Map<string, unknown>();
    for (const run of runs) for (const x of q) before.set(`${run.full_name}|${x.question}`, await lexical.loadCodeTextHits(c, run.id, x.terms));
    const sizeBefore = (await c.query(`SELECT pg_total_relation_size('code_chunks') AS b`)).rows[0].b;

    // 1. A failure inside the migration leaves nothing behind; a retry succeeds.
    const failing = FORWARD.replace(/\nCOMMIT;/, '\nSELECT 1 / 0;\nCOMMIT;');
    try { await c.query(failing); log('FAIL-SIM', 'unexpectedly succeeded'); } catch (error) { log('FAIL-SIM', 'error:', (error as Error).message); }
    await c.query('ROLLBACK').catch(() => {});
    log('AFTER-FAILED-MIGRATION', await shape(), { chunks: (await c.query('SELECT count(*)::int AS n FROM code_chunks')).rows[0].n });

    // 2. Apply the proposal as written, timing each statement.
    for (const stmt of statements(FORWARD)) {
        const t = performance.now(); await c.query(stmt);
        log('MIGRATE', `${Math.round(performance.now() - t)} ms`, stmt.replace(/\s+/g, ' ').slice(0, 80));
    }
    log('AFTER-MIGRATION', await shape(), { chunks, nullVectors: (await c.query('SELECT count(*)::int AS n FROM code_chunks WHERE search_vector IS NULL')).rows[0].n });
    log('SIZE', { before: sizeBefore, after: (await c.query(`SELECT pg_total_relation_size('code_chunks') AS b`)).rows[0].b, runIndex: (await c.query(`SELECT pg_relation_size('code_chunks_analysis_run_idx') AS b`)).rows[0].b });
    log('VECTOR-EQUALS-CURRENT-EXPRESSION', (await c.query(`SELECT count(*) FILTER (WHERE search_vector IS DISTINCT FROM to_tsvector('simple', left(content, ${lexical.MAX_INDEXED_CHARS}) || ' ' || ${sqlSplit('left(content, ' + lexical.MAX_INDEXED_CHARS + ')')}))::int AS differing, count(*)::int AS total FROM code_chunks`)).rows[0]);

    // 3. Parity, match counts and latency.
    let mismatches = 0;
    for (const run of runs) for (const x of q) {
        const after = await proposed(c, run.id, x.terms);
        if (JSON.stringify(after) !== JSON.stringify(before.get(`${run.full_name}|${x.question}`))) { mismatches++; log('MISMATCH', run.full_name, x.question); }
        const query = lexical.orQuery(x.terms);
        const matches = query ? (await c.query(`SELECT count(*)::int AS n, (SELECT count(*)::int FROM code_chunks WHERE analysis_run_id = $1) AS of FROM code_chunks c JOIN repository_files rf ON rf.id = c.repository_file_id JOIN file_analyses fa ON fa.repository_file_id = c.repository_file_id AND fa.analysis_run_id = c.analysis_run_id AND fa.status = 'analyzed' WHERE c.analysis_run_id = $1 AND NOT ${lexical.GENERATED_PATH_SQL} AND c.search_vector @@ to_tsquery('simple', $2)`, [run.id, query])).rows[0] : { n: 0, of: 0 };
        const times: number[] = [];
        for (let i = 0; i < 3; i++) await proposed(c, run.id, x.terms);
        for (let i = 0; i < REPS; i++) { const t = performance.now(); await proposed(c, run.id, x.terms); times.push(performance.now() - t); }
        log('PROPOSED', { repo: run.full_name.replace('bench/', ''), category: x.category, question: x.question, matchingChunks: matches.n, runChunks: matches.of, ...stats(times) });
    }
    log('PARITY', { compared: before.size, mismatches });

    // 4. Current (unchanged) application code still ingests: the trigger fills vectors.
    const r1 = await timedIngest(schema.pool, user, 'octokit-zod');
    serve('codeatlas', mutate(repos['codeatlas'], 7));
    const r2 = await timedIngest(schema.pool, user, 'codeatlas');
    log('INGEST-WITH-CURRENT-CODE', { unchangedReingestMs: Math.round(r1.totalMs), changedReingestMs: Math.round(r2.totalMs), nullVectors: (await c.query('SELECT count(*)::int AS n FROM code_chunks WHERE search_vector IS NULL')).rows[0].n,
        wrongVectors: (await c.query(`SELECT count(*)::int AS n FROM code_chunks WHERE search_vector IS DISTINCT FROM code_chunk_search_vector(content)`)).rows[0].n });

    // 5. Copy-forward cost with the trigger present: vector copied (updated code) vs filled by trigger (current code).
    const run = runs.find((r: any) => r.full_name === 'bench/octokit-zod');
    const repoId = (await c.query('SELECT repository_id FROM analysis_runs WHERE id = $1', [run.id])).rows[0].repository_id;
    for (const [label, cols] of [['copy-forward, vector copied (updated code)', ', search_vector'], ['copy-forward, trigger computes (current code)', '']] as const) {
        const times: number[] = []; let rows = 0;
        for (let i = 0; i < 10; i++) {
            await c.query('BEGIN');
            const target = (await c.query(`INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status) VALUES ($1, 'copy', 'v', 'running') RETURNING id`, [repoId])).rows[0].id;
            const t = performance.now();
            rows = (await c.query(`INSERT INTO code_chunks (repository_file_id, analysis_run_id, chunk_index, start_line, end_line, content, content_sha256, metadata${cols}) SELECT repository_file_id, $2, chunk_index, start_line, end_line, content, content_sha256, metadata${cols} FROM code_chunks WHERE analysis_run_id = $1`, [run.id, target])).rowCount;
            times.push(performance.now() - t);
            await c.query('ROLLBACK');
        }
        log('COPY', label, { rows, ...stats(times) });
    }

    // 6. Rollback, then the Phase 2 search must return exactly what it did before.
    await c.query(DOWN);
    log('AFTER-ROLLBACK', await shape(), { chunks: (await c.query('SELECT count(*)::int AS n FROM code_chunks')).rows[0].n });
    let rollbackMismatches = 0;
    for (const run of runs) for (const x of q) {
        if (JSON.stringify(await lexical.loadCodeTextHits(c, run.id, x.terms)) !== JSON.stringify(before.get(`${run.full_name}|${x.question}`))) rollbackMismatches++;
    }
    const r3 = await timedIngest(schema.pool, user, 'router-undici-vitest');
    log('ROLLBACK-PARITY', { compared: before.size, mismatches: rollbackMismatches, ingestAfterRollbackMs: Math.round(r3.totalMs) });
    // Retry safety of the rollback itself.
    await c.query(DOWN);
    log('ROLLBACK-RERUN', 'ok', await shape());
} finally {
    c.release();
    await schema.dispose();
}

function sqlSplit(column: string) {
    return `regexp_replace(regexp_replace(regexp_replace(regexp_replace(${column}, '([a-z0-9])([A-Z])', '\\1 \\2', 'g'), '([A-Z]+)([A-Z][a-z])', '\\1 \\2', 'g'), '([A-Za-z])([0-9])', '\\1 \\2', 'g'), '[_$./-]+', ' ', 'g')`;
}
