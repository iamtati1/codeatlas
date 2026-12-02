import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const API = resolve(HERE, '../../../apps/api/src');
export const { createTestSchema } = await import(`${API}/test-support/database.ts`);
export const { configureGitHub } = await import(`${API}/services/github.ts`);
export const { ingestRepository } = await import(`${API}/services/repository-ingestion.ts`);
export const lexical = await import(`${API}/services/retrieval/lexical.ts`);
export const { loadDocumentationHits } = await import(`${API}/services/retrieval/documentation.ts`);
export const { normalizeQuestion } = await import(`${API}/services/retrieval/query.ts`);

/** Results are written here (default: a temp directory), never into the repository. */
export const SP = process.env.BENCH_OUT ?? join(tmpdir(), 'codeatlas-chunk-search-bench');
mkdirSync(SP, { recursive: true });
export const PROPOSALS = resolve(HERE, '..');
export const sqlFile = (name: string) => readFileSync(join(HERE, name), 'utf8');

const sha = (c: string) => createHash('sha1').update(c).digest('hex');
const repos = new Map<string, Record<string, string>>();
const blobs = new Map<string, string>();
export function serve(name: string, files: Record<string, string>) {
    repos.set(name, files);
    for (const c of Object.values(files)) blobs.set(sha(c), c);
}
configureGitHub({ octokit: { rest: {
    repos: {
        get: async (p: { repo: string }) => ({ data: { id: [...repos.keys()].indexOf(p.repo) + 1, owner: { login: 'bench' }, name: p.repo, full_name: `bench/${p.repo}`, description: null, default_branch: 'main', visibility: 'public', html_url: `https://github.com/bench/${p.repo}` } }),
        getBranch: async () => ({ data: { commit: { sha: `c${Date.now()}${Math.random()}` } } }),
    },
    git: {
        getTree: async (p: { repo: string }) => ({ data: { truncated: false, tree: Object.entries(repos.get(p.repo)!).map(([path, c]) => ({ type: 'blob', path, sha: sha(c), size: Buffer.byteLength(c) })) } }),
        getBlob: async (p: { file_sha: string }) => { const c = blobs.get(p.file_sha)!; return { data: { encoding: 'base64', content: Buffer.from(c).toString('base64'), size: Buffer.byteLength(c) } }; },
    },
} } } as never);

/** Changes every 20th file (5%), as a typical incremental re-ingest. */
export function mutate(files: Record<string, string>, round: number) {
    const out = { ...files };
    Object.keys(out).sort().forEach((path, i) => { if (i % 20 === 0) out[path] = `${out[path]}\n// edit ${round}\n`; });
    return out;
}

export async function timedIngest(pool: unknown, ownerUserId: string, repo: string) {
    let persistAt = 0; let persistMs = 0;
    const t = performance.now();
    const result = await ingestRepository(pool, { ownerUserId, owner: 'bench', repo }, {
        onProgress: (e: { phase: string }) => {
            if (e.phase === 'persisting') persistAt = performance.now();
            if (e.phase === 'resolving_dependencies') persistMs = performance.now() - persistAt;
        },
    });
    return { totalMs: performance.now() - t, persistFilesMs: persistMs, result };
}

export const stats = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const q = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
    return { median: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), min: +s[0].toFixed(1) };
};
