
import { fileURLToPath } from 'node:url';
import type { LanguageId } from './types.js';

/**
 * Grammar WebAssembly files are vendored in `apps/api/grammars/` and
 * pinned by `grammars.lock.json`. The directory sits outside `src/`, so
 * this relative URL resolves identically from `src/analysis/` (tsx, vitest)
 * and from `dist/analysis/` (compiled build).
 */
const GRAMMARS_DIRECTORY_URL = new URL('../../grammars/', import.meta.url);

export const GRAMMAR_FILES: Readonly<Record<LanguageId, string>> = {
    javascript: 'tree-sitter-javascript.wasm',
    typescript: 'tree-sitter-typescript.wasm',
    tsx: 'tree-sitter-tsx.wasm',
};

export const GRAMMAR_LOCK_FILE = 'grammars.lock.json';

export function getGrammarPath(fileName: string): string {
    return fileURLToPath(new URL(fileName, GRAMMARS_DIRECTORY_URL));
}
