
import type { RequestHandler, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { HttpError } from './errors.js';

/**
 * DEVELOPMENT IDENTITY SEAM — this is NOT authentication.
 *
 * Until real authentication exists, a local developer can act as one fixed
 * user so that repository ownership can be enforced end to end. It is
 * enabled only when ALL of these hold:
 *
 *   NODE_ENV=development
 *   AUTH_MODE=development
 *   CODEATLAS_DEV_USER_EMAIL=<a valid email>
 *
 * Any other configuration (including NODE_ENV unset, `test`, or
 * `production`) leaves it disabled, and every protected route returns 401.
 * Real authentication replaces `createIdentityMiddleware` without changing
 * the routes, which only read `getRequestUser(response)`.
 */
export interface DevelopmentIdentity {
    email: string;
}

export type DevelopmentIdentityResolution =
    | { enabled: true; identity: DevelopmentIdentity }
    | { enabled: false; reason: string };

export interface RequestUser {
    id: string;
    email: string;
}

const emailSchema = z.email();

export function loadDevelopmentIdentity(
    env: Readonly<Record<string, string | undefined>>
): DevelopmentIdentityResolution {
    if (env.AUTH_MODE !== 'development') {
        return { enabled: false, reason: 'AUTH_MODE is not "development".' };
    }

    if (env.NODE_ENV !== 'development') {
        return {
            enabled: false,
            reason: `AUTH_MODE=development requires NODE_ENV=development (NODE_ENV is ${env.NODE_ENV ? `"${env.NODE_ENV}"` : 'unset'}).`,
        };
    }

    const email = env.CODEATLAS_DEV_USER_EMAIL?.trim().toLowerCase() ?? '';

    if (!emailSchema.safeParse(email).success) {
        return {
            enabled: false,
            reason: 'AUTH_MODE=development requires CODEATLAS_DEV_USER_EMAIL to be a valid email address.',
        };
    }

    return { enabled: true, identity: { email } };
}

/**
 * Attaches the development user to `response.locals.user` when an identity
 * is configured; otherwise attaches nothing. The user row is upserted once
 * and cached; a failed upsert is retried on the next request.
 */
export function createIdentityMiddleware(
    db: Pick<Pool | PoolClient, 'query'>,
    identity: DevelopmentIdentity | null
): RequestHandler {
    let cached: Promise<RequestUser> | null = null;

    const resolveUser = () => {
        cached ??= db
            .query(
                `
                INSERT INTO users (email)
                VALUES ($1)
                ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
                RETURNING id, email
                `,
                [identity!.email]
            )
            .then((result) => ({ id: result.rows[0].id as string, email: result.rows[0].email as string }))
            .catch((error: unknown) => {
                cached = null;
                throw error;
            });

        return cached;
    };

    return (_request, response, next) => {
        if (!identity) {
            next();
            return;
        }

        resolveUser()
            .then((user) => {
                response.locals.user = user;
                next();
            })
            .catch(next);
    };
}

export const requireUser: RequestHandler = (_request, response, next) => {
    if (!response.locals.user) {
        next(new HttpError(401, 'unauthenticated', 'No user identity is available for this request.'));
        return;
    }

    next();
};

export function getRequestUser(response: Response): RequestUser {
    const user = response.locals.user as RequestUser | undefined;

    if (!user) {
        throw new HttpError(401, 'unauthenticated', 'No user identity is available for this request.');
    }

    return user;
}
