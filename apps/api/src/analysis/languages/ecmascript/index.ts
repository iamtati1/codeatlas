
import type { LanguageSupport } from '../../language-support.js';
import { extractEcmascript } from './extract-symbols.js';

/**
 * JavaScript, JSX, TypeScript, and TSX share one extractor: the TypeScript
 * grammars extend the JavaScript grammar and use the same node types for
 * shared syntax. Only the grammar file differs per language.
 */
export const ecmascriptSupport: LanguageSupport = {
    id: 'ecmascript',
    languages: ['javascript', 'typescript', 'tsx'],
    extract: extractEcmascript,
};
