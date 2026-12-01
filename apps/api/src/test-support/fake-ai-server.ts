import { createHash } from 'node:crypto';
import { Pool } from 'pg';

/**
 * LOCAL VERIFICATION ONLY. Never used by the production server.
 *
 * Starts the API on 127.0.0.1 with the deterministic fake provider and seeds
 * the controlled QA fixture through an in-memory GitHub, so the assistant can
 * be exercised in a browser without any external calls. It refuses to run
 * unless DATABASE_URL points at a database whose name starts with
 * `codeatlas_m4_qa`, so it cannot touch development or other QA data.
 *
 *   DATABASE_URL=postgresql://localhost/codeatlas_m4_qa API_PORT=4320 \
 *     node --import tsx src/test-support/fake-ai-server.ts
 */

const databaseUrl = process.env.DATABASE_URL ?? '';
const port = Number(process.env.API_PORT ?? 4320);
const email = process.env.CODEATLAS_DEV_USER_EMAIL ?? 'qa@example.test';

const pool = new Pool({ connectionString: databaseUrl, max: 5 });
const { rows } = await pool.query('SELECT current_database() AS name');
if (!String(rows[0].name).startsWith('codeatlas_m4_qa')) {
    console.error(`Refusing to run against ${rows[0].name}: only codeatlas_m4_qa* databases are allowed.`);
    process.exit(1);
}

const { QA_FIXTURE } = await import('./qa-fixture.js');
const { createFakeProvider } = await import('./fake-provider.js');
const { configureGitHub } = await import('../services/github.js');
const { ingestRepository } = await import('../services/repository-ingestion.js');
const { createApp } = await import('../app.js');
const { listen } = await import('../http/listen.js');

const sha = (content: string) => createHash('sha1').update(content).digest('hex');
const repository = {
    id: 777_001,
    owner: { login: 'codeatlas' },
    name: 'qa-fixture',
    full_name: 'codeatlas/qa-fixture',
    description: 'Controlled fixture for assistant verification',
    default_branch: 'main',
    visibility: 'public',
    html_url: 'https://github.com/codeatlas/qa-fixture',
};
configureGitHub({
    octokit: {
        rest: {
            repos: {
                get: async () => ({ data: repository }),
                getBranch: async () => ({ data: { commit: { sha: 'f1x7u4e0000000000000000000000000000000a1' } } }),
            },
            git: {
                getTree: async () => ({
                    data: {
                        truncated: false,
                        tree: Object.entries(QA_FIXTURE).map(([path, content]) => ({ type: 'blob', path, sha: sha(content), size: Buffer.byteLength(content) })),
                    },
                }),
                getBlob: async (params: object) => {
                    const fileSha = (params as { file_sha: string }).file_sha;
                    const content = Object.values(QA_FIXTURE).find((value) => sha(value) === fileSha)!;
                    return { data: { encoding: 'base64', content: Buffer.from(content).toString('base64'), size: Buffer.byteLength(content) } };
                },
            },
        },
    },
});

const user = (await pool.query('INSERT INTO users (email) VALUES ($1) ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id', [email])).rows[0].id;
const existing = await pool.query('SELECT id FROM repositories WHERE owner_user_id = $1 AND full_name = $2', [user, repository.full_name]);
if (existing.rowCount === 0) {
    const seeded = await ingestRepository(pool, { ownerUserId: user, owner: 'codeatlas', repo: 'qa-fixture' });
    console.log(`Seeded ${repository.full_name} as repository ${seeded.repositoryId}.`);
} else {
    console.log(`Repository ${existing.rows[0].id} already seeded.`);
}

const app = createApp({
    pool,
    identity: { email },
    ai: { provider: createFakeProvider({ delayMs: 25, chunkSize: 6 }), timeoutMs: 60_000 },
});
await listen(app, { host: '127.0.0.1', port });
console.log(`Fake-AI verification API on http://127.0.0.1:${port} (fake provider; local only).`);
