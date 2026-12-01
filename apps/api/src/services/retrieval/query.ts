import { extractIdentifiers, looksLikeIdentifier, splitIdentifier } from './identifiers.js';

/**
 * Turns a natural-language question into deterministic search terms.
 *
 * - Plain words are lower-cased; stop words and very short words are dropped.
 * - Identifiers keep their original form (for exact symbol matches) and are
 *   split into parts.
 * - A small concept map adds a few common code synonyms (auth → login,
 *   session, token...). It is deliberately short: every expansion widens
 *   the search, and the map is pinned by tests.
 */

export interface NormalizedQuery {
    question: string;
    /** Lower-case terms for matching, most specific first, bounded. */
    terms: string[];
    /** Identifier-like tokens as written, e.g. `getUserProfile`. */
    identifiers: string[];
    /** Terms added by the concept map, for transparency. */
    expansions: string[];
}

export const MAX_QUERY_TERMS = 16;
export const MAX_QUESTION_LENGTH = 2_000;

const STOP_WORDS = new Set(
    (
        'a an and are as at be been being but by can could do does did doing for from had has have how i if in into is it its ' +
        'me my of on or our please should so than that the their them then there these they this those to us was we were ' +
        'what when where which while who whom why will with would you your about after again all also any because before ' +
        'between both each few more most other over same some such through under until up very explain show tell find ' +
        'work works working happen happens handled handle code file files repository project function functions make change ' +
        'add want get does use used using'
    ).split(/\s+/)
);

/** Words too generic to match symbol names by substring. Exact matches still count. */
export const GENERIC_CODE_WORDS = new Set([
    'get', 'set', 'new', 'add', 'data', 'value', 'values', 'type', 'types', 'item', 'items', 'list', 'index', 'main',
    'util', 'utils', 'helper', 'helpers', 'handler', 'handle', 'test', 'tests', 'init', 'run', 'create', 'update', 'delete',
]);

/** Concept → related identifiers commonly used in code for it. */
const CONCEPTS: Record<string, string[]> = {
    auth: ['authenticate', 'authentication', 'login', 'session', 'token', 'jwt', 'password', 'credential'],
    authentication: ['auth', 'authenticate', 'login', 'session', 'token', 'jwt', 'password', 'credential'],
    authorization: ['authorize', 'permission', 'role', 'guard', 'policy'],
    login: ['auth', 'signin', 'session', 'password'],
    registration: ['register', 'signup', 'user'],
    register: ['registration', 'signup'],
    signup: ['register', 'registration'],
    database: ['db', 'query', 'sql', 'pool', 'repository', 'model'],
    db: ['database', 'query', 'sql', 'pool'],
    config: ['configuration', 'env', 'settings', 'options'],
    configuration: ['config', 'env', 'settings', 'options'],
    route: ['router', 'routes', 'endpoint', 'handler'],
    endpoint: ['route', 'router', 'api'],
    error: ['errors', 'exception', 'throw'],
    test: ['spec', 'describe', 'expect'],
    submit: ['submission', 'create', 'post', 'enqueue'],
    task: ['tasks', 'job', 'queue'],
    queue: ['job', 'jobs', 'enqueue', 'worker'],
    cache: ['caching', 'memo', 'memoize'],
    parse: ['parser', 'parsing'],
};

function stem(word: string): string {
    // Light, predictable normalization only (no linguistic stemming).
    if (word.length > 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
    if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
    return word;
}

export function normalizeQuestion(input: string): NormalizedQuery {
    const question = input.slice(0, MAX_QUESTION_LENGTH).trim();
    const identifiers = extractIdentifiers(question).filter(looksLikeIdentifier);
    const ordered: string[] = [];
    const add = (term: string) => {
        if (term.length >= 2 && !ordered.includes(term)) ordered.push(term);
    };

    // Identifiers first: they are the most specific signal.
    for (const identifier of identifiers) {
        const parts = splitIdentifier(identifier);
        if (parts.length > 1) add(parts.join(''));
        for (const part of parts) if (!STOP_WORDS.has(part)) add(part);
    }

    for (const raw of question.split(/[^A-Za-z0-9_$.-]+/)) {
        if (!raw || looksLikeIdentifier(raw)) continue;
        for (const part of splitIdentifier(raw)) {
            if (part.length < 3 || STOP_WORDS.has(part)) continue;
            add(part);
            const stemmed = stem(part);
            if (stemmed !== part) add(stemmed);
        }
    }

    const expansions: string[] = [];
    for (const term of [...ordered]) {
        for (const related of CONCEPTS[term] ?? []) {
            if (!ordered.includes(related) && !expansions.includes(related)) expansions.push(related);
        }
    }

    const terms = [...ordered, ...expansions].slice(0, MAX_QUERY_TERMS);
    return {
        question,
        terms,
        identifiers,
        expansions: expansions.filter((term) => terms.includes(term)),
    };
}

/** Terms safe to place in a to_tsquery expression: letters and digits only. */
export function tsqueryTerms(terms: readonly string[]): string[] {
    return terms.map((term) => term.toLowerCase().replace(/[^a-z0-9]/g, '')).filter((term) => term.length >= 2);
}
