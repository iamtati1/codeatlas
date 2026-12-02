import { writeFileSync, appendFileSync } from 'node:fs';
import { corpora } from './corpus.mts';
import { createTestSchema, serve, mutate, timedIngest, lexical, loadDocumentationHits, normalizeQuestion, stats, SP, sqlFile } from './common.mts';

const OUT = `${SP}/read-results.txt`;
writeFileSync(OUT, '');
const log = (...a: unknown[]) => { const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); console.log(line); appendFileSync(OUT, line + '\n'); };
const REPS = Number(process.env.REPS ?? 25);

const QUERIES: [string, string][] = [
    ['typical', 'How does authentication work?'],
    ['typical', 'How are failed HTTP requests retried?'],
    ['typical', 'How is pagination implemented?'],
    ['common', 'Where is the function that returns the value?'],
    ['common', 'What does this module export?'],
    ['rare-identifier', 'Where is safeParse defined?'],
    ['rare-identifier', 'What calls createGitHubClient?'],
    ['rare-identifier', 'Where is paginateRest used?'],
    ['few-matches', 'How does the throttling plugin handle secondary rate limits?'],
    ['many-matches', 'Where are types and interfaces declared?'],
    ['many-matches', 'How are errors thrown?'],
    ['no-matches', 'Where is quuxfrobnicate implemented?'],
];

/** The proposed code search: same SQL shape, stored vector instead of building one. */
async function proposedCodeHits(db: any, runId: string, terms: readonly string[], limit = 40) {
    const query = lexical.orQuery(terms);
    if (!query) return [];
    const result = await db.query(`
        SELECT c.repository_file_id, rf.path, c.chunk_index, c.start_line, c.end_line,
               ts_rank_cd(c.search_vector, q.q) AS rank
        FROM code_chunks c
        JOIN repository_files rf ON rf.id = c.repository_file_id
        JOIN file_analyses fa
          ON fa.repository_file_id = c.repository_file_id AND fa.analysis_run_id = c.analysis_run_id
         AND fa.status = 'analyzed'
        CROSS JOIN (SELECT to_tsquery('simple', $2) AS q) q
        WHERE c.analysis_run_id = $1
          AND NOT ${lexical.GENERATED_PATH_SQL}
          AND c.search_vector @@ q.q
        ORDER BY rank DESC, rf.path COLLATE "C", c.chunk_index
        LIMIT $3`, [runId, query, limit]);
    return result.rows.map((row: any) => ({ fileId: row.repository_file_id, path: row.path, chunkIndex: row.chunk_index, startLine: row.start_line, endLine: row.end_line, rank: Number(row.rank) }));
}

const schema = await createTestSchema();
const client = await schema.pool.connect();
try {
    const user = (await client.query(`INSERT INTO users (email) VALUES ('bench@example.test') RETURNING id`)).rows[0].id;
    const repos = corpora();
    for (const [name, files] of Object.entries(repos)) serve(name, files);
    const ingests: Record<string, unknown> = {};
    for (const name of Object.keys(repos)) { const r = await timedIngest(schema.pool, user, name); ingests[name] = { totalMs: Math.round(r.totalMs), chunks: r.result.chunksCreated }; }
    serve('octokit-zod', mutate(repos['octokit-zod'], 1));
    const re = await timedIngest(schema.pool, user, 'octokit-zod');
    ingests['octokit-zod (re-ingest, 5% changed)'] = { totalMs: Math.round(re.totalMs) };
    log('INGEST', ingests);
    await client.query('ANALYZE');

    const runs = (await client.query(`
        SELECT r.full_name, ar.id, ar.completed_at,
               (SELECT count(*)::int FROM code_chunks c WHERE c.analysis_run_id = ar.id) AS chunks,
               (SELECT count(*)::int FROM code_chunks c JOIN file_analyses fa ON fa.repository_file_id = c.repository_file_id AND fa.analysis_run_id = c.analysis_run_id AND fa.status = 'analyzed' WHERE c.analysis_run_id = ar.id) AS analyzed_chunks
        FROM analysis_runs ar JOIN repositories r ON r.id = ar.repository_id WHERE ar.status = 'succeeded' ORDER BY ar.completed_at`)).rows;
    log('RUNS', runs);
    log('TABLE', (await client.query(`SELECT count(*)::int AS chunks, pg_size_pretty(pg_total_relation_size('code_chunks')) AS total FROM code_chunks`)).rows[0]);
    const targets = [runs.filter((r: any) => r.full_name === 'bench/octokit-zod').at(-1), runs.find((r: any) => r.full_name === 'bench/router-undici-vitest')];

    const q = QUERIES.map(([category, question]) => ({ category, question, terms: normalizeQuestion(question).terms as string[] }));
    log('TERMS', q.map((x) => ({ question: x.question, terms: x.terms })));

    async function measure(label: string, fn: (runId: string, terms: string[]) => Promise<unknown[]>) {
        const rows: Record<string, unknown>[] = [];
        const results = new Map<string, unknown[]>();
        for (const target of targets) for (const x of q) {
            for (let i = 0; i < 3; i++) await fn(target.id, x.terms);
            const times: number[] = []; let hits: unknown[] = [];
            for (let i = 0; i < REPS; i++) { const t = performance.now(); hits = await fn(target.id, x.terms); times.push(performance.now() - t); }
            results.set(`${target.full_name}|${x.question}`, hits);
            rows.push({ variant: label, repo: target.full_name.replace('bench/', ''), category: x.category, question: x.question, hits: hits.length, ...stats(times) });
        }
        for (const r of rows) log('TIMING', r);
        return results;
    }
    const sizes = async (label: string) => log('SIZES', label, (await client.query(`
        SELECT pg_size_pretty(pg_relation_size('code_chunks')) AS heap,
               pg_size_pretty(pg_total_relation_size('code_chunks') - pg_relation_size('code_chunks') - pg_indexes_size('code_chunks')) AS toast,
               pg_size_pretty(pg_indexes_size('code_chunks')) AS indexes,
               pg_size_pretty(pg_total_relation_size('code_chunks')) AS total,
               pg_total_relation_size('code_chunks') AS total_bytes`)).rows[0],
        (await client.query(`SELECT indexrelname, pg_size_pretty(pg_relation_size(indexrelid)) AS size FROM pg_stat_user_indexes WHERE relname = 'code_chunks' ORDER BY 1`)).rows);
    const explain = async (label: string, sql: string, params: unknown[]) => {
        const plan = (await client.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params)).rows.map((r: any) => r['QUERY PLAN']).join('\n');
        appendFileSync(`${SP}/plans.txt`, `\n===== ${label}\n${plan}\n`);
    };
    writeFileSync(`${SP}/plans.txt`, '');
    const timed = async (label: string, sql: string) => { const t = performance.now(); await client.query(sql); log('DDL', label, Math.round(performance.now() - t), 'ms'); };

    // Docs search (unchanged by the proposal) for context.
    await measure('docs-search (unchanged)', (runId, terms) => loadDocumentationHits(client, runId, terms));

    await sizes('baseline');
    const v0 = await measure('V0 current (Phase 2)', (runId, terms) => lexical.loadCodeTextHits(client, runId, terms));
    for (const x of [q[3], q[5], q[10]]) {
        let captured: [string, unknown[]] | null = null;
        const spy = { query: (text: string, params: unknown[]) => { captured = [text, params]; return client.query(text, params); } };
        await lexical.loadCodeTextHits(spy, targets[0].id, x.terms);
        await explain(`V0 ${x.category} ${x.question}`, captured![0], captured![1]);
    }
    await timed('CREATE btree (analysis_run_id)', 'CREATE INDEX code_chunks_analysis_run_idx ON code_chunks (analysis_run_id)');
    await client.query('ANALYZE code_chunks');
    await measure('V1 current + run btree', (runId, terms) => lexical.loadCodeTextHits(client, runId, terms));
    await client.query('DROP INDEX code_chunks_analysis_run_idx');

    const sql = sqlFile('variant-generated.sql').split(';').map((s) => s.trim()).filter((s) => s && !s.split('\n').every((l) => l.startsWith('--')));
    for (const stmt of sql) await timed(stmt.replace(/\s+/g, ' ').slice(0, 70), stmt);
    await timed('ANALYZE', 'ANALYZE code_chunks');
    await sizes('generated column + GIN + run btree');
    log('VECTOR', (await client.query(`SELECT round(avg(pg_column_size(search_vector))) AS avg_bytes, pg_size_pretty(sum(pg_column_size(search_vector))) AS total, round(avg(pg_column_size(content))) AS avg_content_bytes FROM code_chunks`)).rows[0]);
    const v2 = await measure('V2 stored + GIN + run btree', (runId, terms) => proposedCodeHits(client, runId, terms));

    // Parity: identical rows, order and rank.
    let mismatches = 0;
    for (const [key, rows] of v0) { if (JSON.stringify(rows) !== JSON.stringify(v2.get(key))) { mismatches++; log('MISMATCH', key, { current: rows.length, proposed: v2.get(key)?.length }); } }
    log('PARITY', { compared: v0.size, mismatches });

    for (const x of [q[3], q[5], q[10]]) {
        const target = targets[0];
        const query = lexical.orQuery(x.terms);
        await explain(`V2 ${x.category} ${x.question}`, `SELECT c.id, ts_rank_cd(c.search_vector, q.q) AS rank FROM code_chunks c JOIN repository_files rf ON rf.id = c.repository_file_id JOIN file_analyses fa ON fa.repository_file_id = c.repository_file_id AND fa.analysis_run_id = c.analysis_run_id AND fa.status = 'analyzed' CROSS JOIN (SELECT to_tsquery('simple', $2) AS q) q WHERE c.analysis_run_id = $1 AND NOT ${lexical.GENERATED_PATH_SQL} AND c.search_vector @@ q.q ORDER BY rank DESC, rf.path COLLATE "C", c.chunk_index LIMIT 40`, [target.id, query]);
    }
    await client.query('DROP INDEX code_chunks_analysis_run_idx'); await client.query('ANALYZE code_chunks');
    await measure('V2a stored + GIN (no run btree)', (runId, terms) => proposedCodeHits(client, runId, terms));
    await client.query('CREATE INDEX code_chunks_analysis_run_idx ON code_chunks (analysis_run_id)'); await client.query('DROP INDEX code_chunks_search_vector_idx'); await client.query('ANALYZE code_chunks');
    await measure('V2c stored + run btree (no GIN)', (runId, terms) => proposedCodeHits(client, runId, terms));
    // Current-code plans, for comparison (vectors built per row).
    await client.query('DROP INDEX code_chunks_analysis_run_idx'); await client.query('ANALYZE code_chunks');
} finally {
    client.release();
    await schema.dispose();
}
