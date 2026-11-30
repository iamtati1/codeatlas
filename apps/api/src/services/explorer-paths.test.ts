
import { describe, expect, it } from 'vitest';
import { HttpError } from '../http/errors.js';
import {
    assertCursorSnapshot,
    decodeCursor,
    encodeCursor,
    escapeLikePattern,
    MAX_PATH_LENGTH,
    parseRepositoryPath,
} from './explorer-paths.js';

describe('parseRepositoryPath', () => {
    it.each(['src', 'src/lib/a.ts', '.github/workflows/ci.yml', 'a b/c-d_e.f', 'é/😀.ts', '...', '.env'])(
        'accepts %j',
        (path) => {
            expect(parseRepositoryPath(path, { allowRoot: false })).toBe(path);
        }
    );

    it('accepts the root only when allowed', () => {
        expect(parseRepositoryPath(undefined, { allowRoot: true })).toBe('');
        expect(parseRepositoryPath('', { allowRoot: true })).toBe('');
        expect(() => parseRepositoryPath('', { allowRoot: false })).toThrow(HttpError);
        expect(() => parseRepositoryPath(undefined, { allowRoot: false })).toThrow(HttpError);
    });

    it.each([
        '/src',
        'src/',
        'src//lib',
        './src',
        'src/./lib',
        'src/../secret',
        '..',
        'src\\lib',
        'src\u0000x',
        'x'.repeat(MAX_PATH_LENGTH + 1),
    ])('rejects %j with a 400', (path) => {
        expect(() => parseRepositoryPath(path, { allowRoot: true })).toThrow(
            expect.objectContaining({ status: 400, code: 'invalid_request' })
        );
    });

    it('rejects repeated or non-string query values', () => {
        expect(() => parseRepositoryPath(['a', 'b'], { allowRoot: true })).toThrow(HttpError);
        expect(() => parseRepositoryPath({ a: 1 }, { allowRoot: true })).toThrow(HttpError);
    });
});

describe('escapeLikePattern', () => {
    it('escapes LIKE wildcards and the escape character', () => {
        expect(escapeLikePattern('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
        expect(escapeLikePattern('plain.name')).toBe('plain.name');
    });
});

describe('cursors', () => {
    it('round-trips a run-bound position', () => {
        const cursor = encodeCursor('run-1', ['Foo.bar', 'src/a.ts', 3, 0]);

        expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(decodeCursor(cursor)).toEqual({ runId: 'run-1', position: ['Foo.bar', 'src/a.ts', 3, 0] });
    });

    it.each(['not-base64!', Buffer.from('{"r":1}').toString('base64url'), Buffer.from('[]').toString('base64url')])(
        'rejects a malformed cursor %j',
        (cursor) => {
            expect(() => decodeCursor(cursor)).toThrow(expect.objectContaining({ status: 400, code: 'invalid_cursor' }));
        }
    );

    it('rejects a cursor from another snapshot with 409', () => {
        expect(() => assertCursorSnapshot('run-1', 'run-2')).toThrow(
            expect.objectContaining({ status: 409, code: 'snapshot_changed' })
        );
        expect(() => assertCursorSnapshot('run-2', 'run-2')).not.toThrow();
    });
});
