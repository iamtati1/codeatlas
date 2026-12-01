/**
 * Identifier-aware term handling for code retrieval.
 *
 * PostgreSQL's text-search parser keeps `getUserProfile` as one token, so a
 * question about "user profile" would never match it. Splitting identifiers
 * at camelCase, PascalCase, acronym, `_`, `-`, `.` and `$` boundaries gives
 * overlapping terms (`get`, `user`, `profile`) while the original form
 * (`getuserprofile`) is kept for exact matches.
 */

/** Splits one identifier into lower-case parts. `XMLHttpRequest` → xml, http, request. */
export function splitIdentifier(identifier: string): string[] {
    return identifier
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([A-Za-z])([0-9])/g, '$1 $2')
        .split(/[^A-Za-z0-9]+/)
        .map((part) => part.toLowerCase())
        .filter((part) => part.length > 0);
}

/** Identifier-like tokens in free text, original form kept (`getUserProfile`, `user_profile`, `auth.service`). */
export function extractIdentifiers(text: string): string[] {
    const found = new Set<string>();
    for (const match of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*(?:[.\-][A-Za-z_$][A-Za-z0-9_$]*)*/g)) {
        found.add(match[0]);
    }
    return [...found];
}

/** True for tokens that are clearly identifiers rather than plain words. */
export function looksLikeIdentifier(token: string): boolean {
    return /[a-z][A-Z]|[A-Z]{2,}[a-z]|[_$.]|-[a-z]/.test(token) || /^[A-Z][a-z]+[A-Z]/.test(token);
}

/**
 * Lower-case search terms for a piece of text: each identifier's parts plus,
 * for compound identifiers, the joined original (`getuserprofile`).
 */
export function termsForText(text: string): string[] {
    const terms = new Set<string>();
    for (const identifier of extractIdentifiers(text)) {
        const parts = splitIdentifier(identifier);
        for (const part of parts) terms.add(part);
        if (parts.length > 1) terms.add(parts.join(''));
    }
    return [...terms];
}

/**
 * The same splitting, as a PostgreSQL expression over a text column, so
 * full-text search can match identifier parts inside source. Must stay
 * consistent with `splitIdentifier`.
 */
export function sqlIdentifierSplit(column: string): string {
    return `regexp_replace(regexp_replace(regexp_replace(regexp_replace(${column},
        '([a-z0-9])([A-Z])', '\\1 \\2', 'g'),
        '([A-Z]+)([A-Z][a-z])', '\\1 \\2', 'g'),
        '([A-Za-z])([0-9])', '\\1 \\2', 'g'),
        '[_$./-]+', ' ', 'g')`;
}
