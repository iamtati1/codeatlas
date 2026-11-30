
import { z } from 'zod';
import { HttpError } from './errors.js';

/** Ids that are not UUIDs cannot exist: answer 404, not 400 or 500. */
export function idOrNotFound(value: unknown, code: string, message: string): string {
    const parsed = z.uuid().safeParse(value);

    if (!parsed.success) {
        throw new HttpError(404, code, message);
    }

    return parsed.data;
}

export const repositoryNotFound = () =>
    new HttpError(404, 'repository_not_found', 'Repository not found.');
