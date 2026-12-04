import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const NM = join(ROOT, 'node_modules');
const EXTS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.md'];

function walk(dir: string, root: string, out: Record<string, string>) {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        let st; try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) { if (name !== 'node_modules' && !name.startsWith('.')) walk(full, root, out); continue; }
        if (!EXTS.some((e) => name.endsWith(e)) || st.size === 0 || st.size >= 1_000_000) continue;
        const text = readFileSync(full, 'utf8');
        if (text.includes('\u0000')) continue;
        out[`/${relative(root, full)}`] = text;
    }
}
function pkg(dirs: [string, string][]) {
    const out: Record<string, string> = {};
    for (const [abs, prefix] of dirs) {
        const files: Record<string, string> = {};
        walk(abs, abs, files);
        for (const [p, c] of Object.entries(files)) out[`${prefix}${p}`] = c;
    }
    return out;
}
/** Real third-party and first-party source, served as three repositories. */
export function corpora() {
    return {
        'octokit-zod': pkg([[`${NM}/@octokit`, 'octokit'], [`${NM}/zod`, 'zod']]),
        'router-undici-vitest': pkg([[`${NM}/react-router`, 'react-router'], [`${NM}/undici`, 'undici'], [`${NM}/vitest`, 'vitest'], [`${NM}/@vitest`, 'at-vitest']]),
        codeatlas: pkg([[`${ROOT}/apps/api/src`, 'apps/api/src'], [`${ROOT}/apps/web/src`, 'apps/web/src'], [`${ROOT}/docs`, 'docs']]),
    };
}
