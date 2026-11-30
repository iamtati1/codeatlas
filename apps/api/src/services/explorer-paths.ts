
import { HttpError } from '../http/errors.js';

export const MAX_PATH_LENGTH = 1_024;

/**
 * Validates a repository-relative POSIX path. Paths are only ever SQL
 * parameters (never file-system paths); the rules keep lookups unambiguous.
 * The empty string is the repository root and is accepted only when
 * `allowRoot` is set.
 */
export function parseRepositoryPath(value: unknown, options: { allowRoot: boolean }): string {
    const path = value === undefined ? '' : value;

    if (typeof path !== 'string') {
        throw invalidPath('The path must be a single string.');
    }

    if (path === '') {
        if (options.allowRoot) {
            return '';
        }
        throw invalidPath('A file path is required.');
    }

    if (path.length > MAX_PATH_LENGTH) {
        throw invalidPath(`The path must be at most ${MAX_PATH_LENGTH} characters.`);
    }

    if (/[\\\u0000]/.test(path) || path.startsWith('/') || path.endsWith('/')) {
        throw invalidPath('The path must be repository-relative, using "/" separators.');
    }

    if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
        throw invalidPath('The path must not contain empty, "." or ".." segments.');
    }

    return path;
}

function invalidPath(message: string) {
    return new HttpError(400, 'invalid_request', message, [{ path: 'path', message }]);
}

/** Escapes `\`, `%`, and `_` so user input matches literally in `LIKE ... ESCAPE '\'`. */
export function escapeLikePattern(value: string): string {
    return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * Opaque pagination cursors. Each is bound to the analysis run it was
 * issued from: a cursor from an older snapshot is rejected rather than used
 * against a newer one.
 */
export function encodeCursor(runId: string, position: unknown[]): string {
    return Buffer.from(JSON.stringify({ r: runId, p: position }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { runId: string; position: unknown[] } {
    try {
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { r?: unknown; p?: unknown };

        if (typeof decoded.r === 'string' && Array.isArray(decoded.p)) {
            return { runId: decoded.r, position: decoded.p };
        }
    } catch {
        // fall through
    }

    throw new HttpError(400, 'invalid_cursor', 'The pagination cursor is invalid.');
}

/** Rejects a cursor issued for a different snapshot than the current one. */
export function assertCursorSnapshot(cursorRunId: string, currentRunId: string): void {
    if (cursorRunId !== currentRunId) {
        throw new HttpError(
            409,
            'snapshot_changed',
            'The repository was re-analyzed since this page was loaded. Start again from the first page.'
        );
    }
}
