import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from '../../test-support/database.js';
import { QA_FIXTURE } from '../../test-support/qa-fixture.js';

const github = vi.hoisted(() => ({ repositories: new Map<string, Map<string, string>>(), hidden: new Set<string>() }));
vi.mock('../github.js', async () => (await import('../../test-support/github-mock.js')).createGitHubMock(github));

const { createApp } = await import('../../app.js');
const { ingestRepository } = await import('../repository-ingestion.js');
const { withReadSnapshot } = await import('../../database/read-snapshot.js');
const { resolveExplorerContext } = await import('../explorer-queries.js');
const { retrieveEvidence } = await import('./retrieve.js');
const { splitIdentifier } = await import('./identifiers.js');
const { sqlIdentifierSplit } = await import('./identifiers.js');
const { DEFAULT_BUDGET } = await import('./budget.js');
const { GENERATED_PATH_SQL, MAX_INDEXED_CHARS, loadCodeTextHits, orQuery } = await import('./lexical.js');
const { normalizeQuestion } = await import('./query.js');

const OWNER = 'qa-owner@example.test';
let schema: TestSchema;
let ownerId: string;
let repositoryId: string;
let firstRunId: string;

const retrieve = (question: string, runId?: string) =>
    withReadSnapshot(schema.pool, async (client) => {
        const context = await resolveExplorerContext(client, repositoryId, ownerId);
        return retrieveEvidence(client, runId ? { ...context, snapshot: { ...context.snapshot, runId } } : context, question);
    });

const keys = (result: Awaited<ReturnType<typeof retrieve>>) => result.evidence.map((item) => item.key);

describe.skipIf(!TEST_DATABASE_URL)('retrieval on a controlled fixture (PostgreSQL)', () => {
    beforeAll(async () => {
        schema = await createTestSchema();
        ownerId = (await schema.pool.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [OWNER])).rows[0].id;
        await schema.pool.query("INSERT INTO users (email) VALUES ('stranger@example.test')");
        github.repositories.set('qa', new Map(Object.entries(QA_FIXTURE)));
        const result = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: 'qa' });
        repositoryId = result.repositoryId;
        firstRunId = result.analysisRunId;
    });

    afterAll(async () => {
        await schema?.dispose();
    });

    it('ranks the authentication code first for "How does authentication work?"', async () => {
        const result = await retrieve('How does authentication work?');
        expect(result.sufficiency.sufficient).toBe(true);
        const top = result.evidence[0]!;
        expect(top).toMatchObject({ path: 'src/auth/session.ts', startLine: 10, endLine: 27, symbol: 'SessionManager', kind: 'code', relation: 'match' });
        expect(top.text.split('\n')[0]).toBe('export class SessionManager {');
        const codePaths = [...new Set(result.evidence.filter((item) => item.kind === 'code').map((item) => item.path))];
        expect(codePaths.slice(0, 3)).toEqual(['src/auth/session.ts', 'src/auth/password.ts', 'src/auth/middleware.ts']);
        // The test file is found but ranks below the implementation.
        expect(codePaths.indexOf('test/session.test.ts')).toBeGreaterThan(2);
    });

    it('finds the handler for registration and task submission questions', async () => {
        const registration = await retrieve('Where is user registration handled?');
        expect(registration.evidence[0]).toMatchObject({ path: 'src/users/register.ts', startLine: 1, endLine: 11 });
        expect(registration.evidence[0]!.reasons).toContain('symbol full: registerUser');

        const tasks = await retrieve('What happens when a task is submitted?');
        expect(tasks.evidence[0]).toMatchObject({ path: 'src/tasks/submit.ts' });
        expect(tasks.evidence.map((item) => item.path)).toContain('src/tasks/queue.ts');
    });

    it('matches identifiers exactly, with exact line ranges', async () => {
        const result = await retrieve('Which files call getUserProfile?');
        expect(result.query.identifiers).toEqual(['getUserProfile']);
        expect(result.evidence[0]).toMatchObject({ path: 'src/users/repository.ts', startLine: 18, endLine: 21, symbol: 'getUserProfile' });
        expect(result.evidence[0]!.text).toBe(QA_FIXTURE['src/users/repository.ts']!.split('\n').slice(17, 21).join('\n'));
    });

    it('adds one dependency hop with the imported symbol', async () => {
        const result = await retrieve('Where is user registration handled?');
        const expanded = result.evidence.find((item) => item.relation === 'imports');
        expect(expanded).toMatchObject({ path: 'src/auth/password.ts', symbol: 'hashPassword', startLine: 3, endLine: 5 });
        expect(expanded!.reasons).toEqual(['imported by src/users/register.ts']);
    });

    it('keeps documentation separate and after code, and excludes generated and minified files', async () => {
        const result = await retrieve('How does authentication work?');
        const kinds = result.evidence.map((item) => item.kind);
        expect(kinds.indexOf('docs')).toBe(kinds.length - 1);
        expect(result.evidence.find((item) => item.kind === 'docs')).toMatchObject({ path: 'README.md' });
        const paths = result.evidence.map((item) => item.path);
        expect(paths).not.toContain('dist/bundle.js');
        expect(paths).not.toContain('vendor/auth.min.js');
        expect(paths).not.toContain('config/settings.json');
    });

    it('says when evidence is insufficient', async () => {
        expect((await retrieve('How is the weather today?')).sufficiency).toEqual({
            sufficient: false,
            reason: 'No source code in this snapshot matched: weather, today.',
        });
        expect((await retrieve('How does it work?')).sufficiency.reason).toMatch(/no searchable terms/);
    });

    it('is deterministic and stays within the context budget', async () => {
        const first = await retrieve('Explain the flow from requireAuth to the database');
        const second = await retrieve('Explain the flow from requireAuth to the database');
        expect(keys(second)).toEqual(keys(first));
        expect(first.evidence[0]).toMatchObject({ path: 'src/auth/middleware.ts', symbol: 'requireAuth' });
        expect(first.evidence.length).toBeLessThanOrEqual(DEFAULT_BUDGET.maxEvidence);
        expect(first.evidence.reduce((sum, item) => sum + item.text.length, 0)).toBeLessThanOrEqual(DEFAULT_BUDGET.maxChars);
    });

    it('preserves exact text, line ranges and hashes', async () => {
        const { createHash } = await import('node:crypto');
        const result = await retrieve('How does authentication work?');
        for (const item of result.evidence) {
            const lines = QA_FIXTURE[item.path]!.split('\n');
            expect(item.text).toBe(lines.slice(item.startLine - 1, item.endLine).join('\n'));
            expect(item.textSha256).toBe(createHash('sha256').update(item.text).digest('hex'));
            expect(item.fileSha256).toBe(createHash('sha256').update(QA_FIXTURE[item.path]!).digest('hex'));
        }
    });

    it('bounds a large function and keeps the excerpt on exact lines', async () => {
        const result = await retrieve('How is buildReport generated?');
        expect(result.evidence[0]).toMatchObject({ path: 'src/big/report.ts', startLine: 1, endLine: 100, truncated: true, symbol: 'buildReport' });
    });

    it('uses the same identifier splitting in SQL as in TypeScript', async () => {
        const samples = ['getUserProfile', 'XMLHttpRequest', 'user_profile', 'auth.service', 'parseURL', 'HTTPServer2'];
        const result = await schema.pool.query(
            `SELECT s, ${sqlIdentifierSplit('s')} AS split FROM unnest($1::text[]) AS s`,
            [samples]
        );
        for (const row of result.rows) {
            expect(row.split.toLowerCase().split(/\s+/).filter(Boolean)).toEqual(splitIdentifier(row.s));
        }
    });

    it('stores exactly the vector code search used to build per query (migration 006)', async () => {
        const content = `left(content, ${MAX_INDEXED_CHARS})`;
        const result = await schema.pool.query(
            `SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE search_vector = to_tsvector('simple', ${content} || ' ' || ${sqlIdentifierSplit(content)}))::int AS same
             FROM code_chunks`
        );
        expect(result.rows[0].total).toBeGreaterThan(0);
        expect(result.rows[0].same).toBe(result.rows[0].total);
    });

    it('returns exactly the rows, order and ranks of the per-query vector search', async () => {
        // The search before migration 006, kept here as the reference.
        const reference = async (runId: string, terms: readonly string[], limit = 40) => {
            const query = orQuery(terms);
            if (!query) return [];
            const content = `left(c.content, ${MAX_INDEXED_CHARS})`;
            const result = await schema.pool.query(
                `SELECT c.repository_file_id, rf.path, c.chunk_index, c.start_line, c.end_line, ts_rank_cd(v.vec, q.q) AS rank
                 FROM code_chunks c
                 JOIN repository_files rf ON rf.id = c.repository_file_id
                 JOIN file_analyses fa ON fa.repository_file_id = c.repository_file_id AND fa.analysis_run_id = c.analysis_run_id AND fa.status = 'analyzed'
                 CROSS JOIN (SELECT to_tsquery('simple', $2) AS q) q
                 CROSS JOIN LATERAL (SELECT to_tsvector('simple', ${content} || ' ' || ${sqlIdentifierSplit(content)}) AS vec) v
                 WHERE c.analysis_run_id = $1 AND NOT ${GENERATED_PATH_SQL} AND v.vec @@ q.q
                 ORDER BY rank DESC, rf.path COLLATE "C", c.chunk_index
                 LIMIT $3`,
                [runId, query, limit]
            );
            return result.rows.map((row) => ({ fileId: row.repository_file_id, path: row.path, chunkIndex: row.chunk_index, startLine: row.start_line, endLine: row.end_line, rank: Number(row.rank) }));
        };
        const questions = [
            'How does authentication work?',
            'Where is user registration handled?',
            'What happens when a task is submitted?',
            'Which files call getUserProfile?',
            'How is buildReport generated?',
            'Where is the function that returns the value?',
            'How is the weather today?',
        ];
        const client = await schema.pool.connect();
        try {
            let compared = 0;
            for (const question of questions) {
                const terms = normalizeQuestion(question).terms;
                const expected = await reference(firstRunId, terms);
                expect(await loadCodeTextHits(client, firstRunId, terms), question).toEqual(expected);
                compared += expected.length;
            }
            expect(compared).toBeGreaterThan(10);
        } finally {
            client.release();
        }
    });

    it('never mixes runs: a pinned older run sees only its own files', async () => {
        github.repositories.get('qa')!.set('src/auth/oauth.ts', 'export function oauthLogin(token: string) {\n    return token;\n}\n');
        const second = await ingestRepository(schema.pool, { ownerUserId: ownerId, owner: 'codeatlas', repo: 'qa' });

        const latest = await retrieve('How does oauthLogin work?');
        expect(latest.runId).toBe(second.analysisRunId);
        // Reused chunks carry their stored vectors into the new run.
        const vectors = await schema.pool.query(
            `SELECT count(*)::int AS total, count(*) FILTER (WHERE search_vector = code_chunk_search_vector(content))::int AS correct
             FROM code_chunks WHERE analysis_run_id = $1`,
            [second.analysisRunId]
        );
        expect(vectors.rows[0].total).toBeGreaterThan(0);
        expect(vectors.rows[0].correct).toBe(vectors.rows[0].total);
        expect(latest.evidence[0]).toMatchObject({ path: 'src/auth/oauth.ts' });

        const pinned = await retrieve('How does oauthLogin work?', firstRunId);
        expect(pinned.runId).toBe(firstRunId);
        expect(pinned.evidence.map((item) => item.path)).not.toContain('src/auth/oauth.ts');
    });

    it('excludes content that fails verification instead of returning it', async () => {
        const runId = (await retrieve('anything at all')).runId;
        await schema.pool.query(
            `UPDATE code_chunks SET content = content || ' tampered'
             WHERE analysis_run_id = $1 AND repository_file_id = (SELECT id FROM repository_files WHERE path = 'src/auth/password.ts')`,
            [runId]
        );
        const result = await retrieve('How are passwords hashed with hashPassword?');
        expect(result.evidence.map((item) => item.path)).not.toContain('src/auth/password.ts');
        expect(result.stats.unavailable).toEqual([{ path: 'src/auth/password.ts', problem: expect.stringMatching(/failed verification/) }]);
    });

    it('serves retrieval over HTTP with ownership checks and validation', async () => {
        const app = (email: string | null) => createApp({ pool: schema.pool, identity: email ? { email } : null, log: { error: () => undefined } });
        const url = `/api/v1/repositories/${repositoryId}/evidence`;

        const ok = await request(app(OWNER)).get(url).query({ q: 'getUserProfile' });
        expect(ok.status).toBe(200);
        expect(ok.body.snapshot.runId).toBe(ok.body.runId);
        expect(ok.body.evidence[0]).toMatchObject({ path: 'src/users/repository.ts', symbol: 'getUserProfile' });

        expect((await request(app('stranger@example.test')).get(url).query({ q: 'auth' })).status).toBe(404);
        expect((await request(app(null)).get(url).query({ q: 'auth' })).status).toBe(401);
        expect((await request(app(OWNER)).get(url)).status).toBe(400);
        expect((await request(app(OWNER)).get(url).query({ q: 'x'.repeat(2_001) })).status).toBe(400);
    });
});
