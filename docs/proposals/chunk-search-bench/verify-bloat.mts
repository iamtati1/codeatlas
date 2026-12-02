import { readFileSync, appendFileSync } from 'node:fs';
import { corpora } from './corpus.mts';
import { createTestSchema, serve, mutate, timedIngest, SP, PROPOSALS } from './common.mts';
const FORWARD = readFileSync(`${PROPOSALS}/006_code_chunk_search_vector.sql`, 'utf8');
const log = (...a: unknown[]) => { const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); console.log(line); appendFileSync(`${SP}/verify-results.txt`, line + '\n'); };
const schema = await createTestSchema();
const c = await schema.pool.connect();
const size = async () => (await c.query(`SELECT pg_relation_size('code_chunks') AS heap, pg_total_relation_size('code_chunks') - pg_relation_size('code_chunks') - pg_indexes_size('code_chunks') AS toast, pg_indexes_size('code_chunks') AS indexes, pg_total_relation_size('code_chunks') AS total FROM (SELECT 1) x`)).rows[0];
try {
    const user = (await c.query(`INSERT INTO users (email) VALUES ('bench@example.test') RETURNING id`)).rows[0].id;
    const repos = corpora();
    for (const [name, files] of Object.entries(repos)) { serve(name, files); await timedIngest(schema.pool, user, name); }
    serve('octokit-zod', mutate(repos['octokit-zod'], 1)); await timedIngest(schema.pool, user, 'octokit-zod');
    await c.query('VACUUM ANALYZE code_chunks');
    log('BLOAT', 'before migration', await size());
    await c.query(FORWARD);
    log('BLOAT', 'after migration', await size());
    let t = performance.now(); await c.query('VACUUM code_chunks'); log('BLOAT', `after VACUUM (${Math.round(performance.now() - t)} ms)`, await size());
    t = performance.now(); await c.query('VACUUM FULL code_chunks'); log('BLOAT', `after VACUUM FULL (${Math.round(performance.now() - t)} ms)`, await size());
} finally { c.release(); await schema.dispose(); }
