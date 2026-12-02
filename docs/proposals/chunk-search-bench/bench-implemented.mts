// Measures the implemented design (migration 006 + updated code) on the same
// corpus and questions as the proposal benchmarks. Disposable schema only.
import { writeFileSync, appendFileSync } from 'node:fs';
import { corpora } from './corpus.mts';
import { createTestSchema, serve, mutate, timedIngest, lexical, normalizeQuestion, stats, SP } from './common.mts';

const OUT = `${SP}/implemented-results.txt`;
writeFileSync(OUT, '');
const log = (...a: unknown[]) => { const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); console.log(line); appendFileSync(OUT, line + '\n'); };
const REPS = Number(process.env.REPS ?? 25);
const INGEST_REPS = Number(process.env.INGEST_REPS ?? 3);
const QUESTIONS = [
    'How does authentication work?', 'How are failed HTTP requests retried?', 'How is pagination implemented?',
    'Where is the function that returns the value?', 'What does this module export?',
    'Where is safeParse defined?', 'What calls createGitHubClient?', 'Where is paginateRest used?',
    'How does the throttling plugin handle secondary rate limits?',
    'Where are types and interfaces declared?', 'How are errors thrown?',
    'Where is quuxfrobnicate implemented?', 'Is zzqvx used?',
];
const repos = corpora();
const steps = ['initial octokit-zod', 'initial router-undici-vitest', 're-ingest 5% changed', 're-ingest unchanged'];
const ingest: Record<string, { total: number[]; persist: number[] }> = {};

for (let rep = 0; rep < INGEST_REPS; rep++) {
    const schema = await createTestSchema();
    const c = await schema.pool.connect();
    try {
        const user = (await c.query(`INSERT INTO users (email) VALUES ('bench@example.test') RETURNING id`)).rows[0].id;
        serve('octokit-zod', repos['octokit-zod']); serve('router-undici-vitest', repos['router-undici-vitest']);
        const record = (step: string, r: { totalMs: number; persistFilesMs: number }) => { const s = (ingest[step] ??= { total: [], persist: [] }); s.total.push(r.totalMs); s.persist.push(r.persistFilesMs); };
        record(steps[0], await timedIngest(schema.pool, user, 'octokit-zod'));
        record(steps[1], await timedIngest(schema.pool, user, 'router-undici-vitest'));
        serve('octokit-zod', mutate(repos['octokit-zod'], rep + 1));
        record(steps[2], await timedIngest(schema.pool, user, 'octokit-zod'));
        record(steps[3], await timedIngest(schema.pool, user, 'octokit-zod'));
        if (rep !== INGEST_REPS - 1) continue;

        log('VECTORS', (await c.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE search_vector = code_chunk_search_vector(content))::int AS correct FROM code_chunks`)).rows[0]);
        log('SIZE', (await c.query(`SELECT count(*)::int AS chunks, pg_total_relation_size('code_chunks') AS bytes FROM code_chunks`)).rows[0]);
        await c.query('ANALYZE');
        const runs = (await c.query(`SELECT DISTINCT ON (r.full_name) r.full_name, ar.id, (SELECT count(*)::int FROM code_chunks WHERE analysis_run_id = ar.id) AS chunks FROM analysis_runs ar JOIN repositories r ON r.id = ar.repository_id WHERE ar.status = 'succeeded' ORDER BY r.full_name, ar.completed_at DESC`)).rows;
        for (const run of runs) for (const question of QUESTIONS) {
            const terms = normalizeQuestion(question).terms;
            for (let i = 0; i < 3; i++) await lexical.loadCodeTextHits(c, run.id, terms);
            const times: number[] = []; let hits = 0;
            for (let i = 0; i < REPS; i++) { const t = performance.now(); hits = (await lexical.loadCodeTextHits(c, run.id, terms)).length; times.push(performance.now() - t); }
            log('SEARCH', { repo: run.full_name.replace('bench/', ''), runChunks: run.chunks, question, hits, ...stats(times) });
        }
    } finally { c.release(); await schema.dispose(); }
}
for (const step of steps) log('INGEST', step, { total: stats(ingest[step].total), persistFiles: stats(ingest[step].persist) });
