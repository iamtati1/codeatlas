import { writeFileSync, appendFileSync } from 'node:fs';
import { corpora } from './corpus.mts';
import { createTestSchema, serve, mutate, timedIngest, SP, sqlFile, stats } from './common.mts';

const OUT = `${SP}/ingest-results.txt`;
writeFileSync(OUT, '');
const log = (...a: unknown[]) => { const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); console.log(line); appendFileSync(OUT, line + '\n'); };
const REPS = Number(process.env.REPS ?? 3);
const repos = corpora();
const statements = (file: string) => sqlFile(file).split(';').map((s) => s.trim()).filter((s) => s && !s.split('\n').every((l) => l.startsWith('--')));

const steps = ['initial octokit-zod', 'initial router-undici-vitest', 're-ingest 5% changed', 're-ingest unchanged'] as const;
type Variant = 'baseline' | 'generated' | 'generated-nogin';
const VARIANTS: Variant[] = ['baseline', 'generated', 'generated-nogin'];
const results: Record<string, Record<string, { total: number[]; persist: number[] }>> = { baseline: {}, generated: {}, 'generated-nogin': {} };

async function oneRun(variant: Variant, rep: number) {
    const schema = await createTestSchema();
    try {
        if (variant !== 'baseline') for (const s of statements(variant === 'generated' ? 'variant-generated.sql' : 'variant-generated-nogin.sql')) await schema.pool.query(s);
        const user = (await schema.pool.query(`INSERT INTO users (email) VALUES ('bench@example.test') RETURNING id`)).rows[0].id;
        serve('octokit-zod', repos['octokit-zod']); serve('router-undici-vitest', repos['router-undici-vitest']);
        const record = (step: string, r: { totalMs: number; persistFilesMs: number }) => {
            const slot = (results[variant][step] ??= { total: [], persist: [] });
            slot.total.push(r.totalMs); slot.persist.push(r.persistFilesMs);
        };
        record(steps[0], await timedIngest(schema.pool, user, 'octokit-zod'));
        record(steps[1], await timedIngest(schema.pool, user, 'router-undici-vitest'));
        serve('octokit-zod', mutate(repos['octokit-zod'], rep + 1));
        record(steps[2], await timedIngest(schema.pool, user, 'octokit-zod'));
        record(steps[3], await timedIngest(schema.pool, user, 'octokit-zod'));
        const size = (await schema.pool.query(`SELECT count(*)::int AS chunks, pg_total_relation_size('code_chunks') AS bytes FROM code_chunks`)).rows[0];
        log('SIZE', variant, rep, size);
        if (rep === REPS - 1) await copyBench(schema, variant);
    } finally { await schema.dispose(); }
}

/** Copy-forward cost for one run's chunks: baseline, generated (recomputes), manual (copies the vector). */
async function copyBench(schema: any, variant: Variant) {
    const c = await schema.pool.connect();
    try {
        const run = (await c.query(`SELECT ar.id, ar.repository_id FROM analysis_runs ar JOIN repositories r ON r.id = ar.repository_id WHERE r.full_name = 'bench/octokit-zod' AND ar.status = 'succeeded' ORDER BY ar.completed_at DESC LIMIT 1`)).rows[0];
        const copy = async (label: string, columns: string) => {
            const times: number[] = []; let rows = 0;
            for (let i = 0; i < 5; i++) {
                await c.query('BEGIN');
                const target = (await c.query(`INSERT INTO analysis_runs (repository_id, commit_sha, analyzer_version, status) VALUES ($1, 'copy', 'v', 'running') RETURNING id`, [run.repository_id])).rows[0].id;
                const t = performance.now();
                rows = (await c.query(`INSERT INTO code_chunks (repository_file_id, analysis_run_id, chunk_index, start_line, end_line, content, content_sha256, metadata${columns ? `, ${columns}` : ''})
                    SELECT repository_file_id, $2, chunk_index, start_line, end_line, content, content_sha256, metadata${columns ? `, ${columns}` : ''} FROM code_chunks WHERE analysis_run_id = $1`, [run.id, target])).rowCount;
                times.push(performance.now() - t);
                await c.query('ROLLBACK');
            }
            log('COPY', label, { rows, ...stats(times) });
        };
        if (variant !== 'baseline') {
            await copy(`${variant}: copy-forward (vector recomputed${variant === 'generated' ? ', GIN maintained' : ''})`, '');
            return;
        }
        await copy('baseline: copy-forward (no vector)', '');
        // Alternative B: manually maintained column. Migration = instant ADD COLUMN + batched backfill + index.
        const chunks = (await c.query('SELECT count(*)::int AS n FROM code_chunks')).rows[0].n;
        let t = performance.now();
        await c.query('ALTER TABLE code_chunks ADD COLUMN search_vector tsvector');
        log('MANUAL-MIGRATION', 'ADD COLUMN (nullable)', Math.round(performance.now() - t), 'ms');
        const expr = statements('variant-generated.sql')[0].match(/AS \(([\s\S]*)\) STORED/)![1];
        t = performance.now(); let batches = 0;
        for (;;) {
            const r = await c.query(`UPDATE code_chunks SET search_vector = ${expr} WHERE id IN (SELECT id FROM code_chunks WHERE search_vector IS NULL LIMIT 2000)`);
            batches++; if (r.rowCount === 0) break;
        }
        log('MANUAL-MIGRATION', `backfill ${chunks} rows in ${batches - 1} batches of 2000`, Math.round(performance.now() - t), 'ms');
        t = performance.now(); await c.query('CREATE INDEX code_chunks_search_vector_idx ON code_chunks USING gin (search_vector)');
        log('MANUAL-MIGRATION', 'CREATE GIN', Math.round(performance.now() - t), 'ms');
        await c.query('VACUUM ANALYZE code_chunks').catch(() => {});
        await copy('manual: copy-forward (vector copied, GIN maintained)', 'search_vector');
        await c.query('DROP INDEX code_chunks_search_vector_idx');
        await copy('manual: copy-forward (vector copied, no GIN)', 'search_vector');
    } finally { c.release(); }
}

for (let rep = 0; rep < REPS; rep++) {
    const order = rep % 3 === 0 ? VARIANTS : rep % 3 === 1 ? [...VARIANTS].reverse() : [VARIANTS[1], VARIANTS[0], VARIANTS[2]];
    for (const variant of order) {
        await oneRun(variant, rep);
        log('DONE', variant, rep);
    }
}
for (const variant of VARIANTS) for (const step of steps) {
    const r = results[variant][step];
    log('INGEST', variant, step, { total: stats(r.total), persistFiles: stats(r.persist) });
}
