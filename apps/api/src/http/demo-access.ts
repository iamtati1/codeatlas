import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { HttpError } from './errors.js';

/**
 * HOSTED PORTFOLIO DEMO — this is NOT user authentication.
 *
 * Two modes, both acting as one demo user (no per-person accounts):
 *
 * - AUTH_MODE=demo   (password): every /api/v1 route needs the shared demo
 *   password; everyone with it sees the same data.
 * - AUTH_MODE=public (read-only): anyone can read the analyzed repository
 *   data (GET/HEAD) without a password. Invariants, enforced server-side:
 *   1. Every other method is refused with 403 `read_only_demo` (deny by
 *      default, so routes added later stay closed).
 *   2. Assistant conversations are owner-only for every method (403
 *      `owner_only`): anonymous visitors cannot list, read, create or ask,
 *      so earlier conversations stay private and no anonymous request can
 *      reach the AI provider. There is no option to open AI to visitors.
 *   3. If CODEATLAS_DEMO_PASSWORD is set, it is an *owner* password: signing
 *      in (the unlinked /owner page) restores the owner's access, with
 *      ingestion still allowlisted and rate limited. Unset: no sign-in.
 *
 * Common to both:
 * - The password and session secret live only in server environment
 *   variables; the browser never receives either.
 * - A successful login sets an HttpOnly, SameSite=Lax cookie holding an
 *   expiry and its HMAC. Nothing is stored server-side; changing
 *   CODEATLAS_SESSION_SECRET signs everyone out.
 * - Login attempts, assistant questions and ingestions are rate limited in
 *   memory (per process: limits reset when the service restarts).
 */

export interface DemoLimits {
    loginAttemptsPer15Minutes: number;
    questionsPerHourPerClient: number;
    questionsPerDay: number;
    ingestionsPerDay: number;
    /** Public mode: API requests per client IP per 10 minutes (reads included). */
    apiRequestsPer10MinutesPerClient: number;
}

export type DemoAccess = 'password' | 'public';

export interface DemoConfig {
    /** `password` (AUTH_MODE=demo) or `public` read-only (AUTH_MODE=public). */
    access: DemoAccess;
    /**
     * Server-side only: never logged, echoed or sent to clients. In public
     * mode it is the optional owner password; empty means no sign-in at all.
     */
    password: string;
    /** Server-side only: signs session cookies. */
    sessionSecret: string;
    /** The single user every demo visitor acts as. */
    email: string;
    /** `owner/repo` (lower case) that may be ingested. Empty: ingestion is off. */
    ingestAllowlist: string[];
    /** Queue the allowlisted repositories at startup when they are missing. */
    seed: boolean;
    sessionHours: number;
    limits: DemoLimits;
}

export const DEMO_COOKIE = 'codeatlas_demo';
export const DEFAULT_DEMO_EMAIL = 'demo@codeatlas.invalid';
export const DEFAULT_DEMO_LIMITS: DemoLimits = {
    loginAttemptsPer15Minutes: 10,
    questionsPerHourPerClient: 20,
    questionsPerDay: 150,
    ingestionsPerDay: 6,
    apiRequestsPer10MinutesPerClient: 600,
};
const DEFAULT_SESSION_HOURS = 12;

const REPOSITORY_NAME = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;

/** Reads AUTH_MODE=demo or AUTH_MODE=public settings; returns null for any other mode. Problems never include secret values. */
export function loadDemoConfig(env: NodeJS.ProcessEnv, problems: string[]): DemoConfig | null {
    const mode = env.AUTH_MODE?.trim();
    if (mode !== 'demo' && mode !== 'public') return null;
    const access: DemoAccess = mode === 'demo' ? 'password' : 'public';

    const password = env.CODEATLAS_DEMO_PASSWORD ?? '';
    const sessionSecret = env.CODEATLAS_SESSION_SECRET ?? '';
    // The password mode always needs both; the public mode only when an owner password is set.
    if (access === 'password' || password !== '') {
        if (password.length < 12) {
            problems.push(
                access === 'password'
                    ? 'AUTH_MODE=demo needs CODEATLAS_DEMO_PASSWORD with at least 12 characters.'
                    : 'CODEATLAS_DEMO_PASSWORD (the owner password in AUTH_MODE=public) needs at least 12 characters, or leave it unset.'
            );
        }
        if (sessionSecret.length < 32) {
            problems.push(
                access === 'password'
                    ? 'AUTH_MODE=demo needs CODEATLAS_SESSION_SECRET with at least 32 characters (use a random value).'
                    : 'AUTH_MODE=public with an owner password needs CODEATLAS_SESSION_SECRET with at least 32 characters (use a random value).'
            );
        }
        if (password && sessionSecret && password === sessionSecret) {
            problems.push('CODEATLAS_SESSION_SECRET must differ from CODEATLAS_DEMO_PASSWORD.');
        }
    }

    // AI for anonymous visitors is not supported; refuse the setting rather than ignore it silently.
    const publicAiRaw = env.CODEATLAS_PUBLIC_AI?.trim().toLowerCase() ?? '';
    if (publicAiRaw !== '' && publicAiRaw !== 'false') {
        problems.push('CODEATLAS_PUBLIC_AI is not supported: AI answers are always off for anonymous visitors. Remove it or set it to "false".');
    }

    const email = (env.CODEATLAS_DEMO_USER_EMAIL?.trim().toLowerCase() || DEFAULT_DEMO_EMAIL);
    if (!z.email().safeParse(email).success) problems.push('CODEATLAS_DEMO_USER_EMAIL must be a valid email address.');

    const ingestAllowlist = (env.CODEATLAS_INGEST_ALLOWLIST ?? '')
        .split(',')
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean);
    const invalid = ingestAllowlist.find((name) => !REPOSITORY_NAME.test(name));
    if (invalid !== undefined) problems.push(`CODEATLAS_INGEST_ALLOWLIST must list owner/repo names separated by commas; "${invalid}" is not one.`);

    const seedRaw = env.CODEATLAS_DEMO_SEED?.trim().toLowerCase() ?? '';
    if (!['', 'true', 'false'].includes(seedRaw)) problems.push('CODEATLAS_DEMO_SEED must be "true" or "false".');

    const number = (name: string, fallback: number, max: number) => {
        const raw = env[name]?.trim();
        if (!raw) return fallback;
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0 || value > max) {
            problems.push(`${name} must be an integer from 0 to ${max}.`);
            return fallback;
        }
        return value;
    };

    return {
        access,
        password,
        sessionSecret,
        email,
        ingestAllowlist,
        seed: seedRaw === 'true',
        sessionHours: number('CODEATLAS_DEMO_SESSION_HOURS', DEFAULT_SESSION_HOURS, 720) || DEFAULT_SESSION_HOURS,
        limits: {
            loginAttemptsPer15Minutes: DEFAULT_DEMO_LIMITS.loginAttemptsPer15Minutes,
            questionsPerHourPerClient: number('CODEATLAS_DEMO_QUESTIONS_PER_HOUR', DEFAULT_DEMO_LIMITS.questionsPerHourPerClient, 10_000),
            questionsPerDay: number('CODEATLAS_DEMO_QUESTIONS_PER_DAY', DEFAULT_DEMO_LIMITS.questionsPerDay, 100_000),
            ingestionsPerDay: number('CODEATLAS_DEMO_INGESTIONS_PER_DAY', DEFAULT_DEMO_LIMITS.ingestionsPerDay, 1_000),
            apiRequestsPer10MinutesPerClient:
                number('CODEATLAS_PUBLIC_API_REQUESTS_PER_10_MINUTES', DEFAULT_DEMO_LIMITS.apiRequestsPer10MinutesPerClient, 1_000_000) ||
                DEFAULT_DEMO_LIMITS.apiRequestsPer10MinutesPerClient,
        },
    };
}

/** True when the request carries a valid demo (or owner) session cookie. */
export function hasDemoSession(demo: DemoConfig, request: Request, now: number = Date.now()): boolean {
    return demo.password !== '' && isValidSessionToken(demo.sessionSecret, readCookie(request, DEMO_COOKIE), now);
}

/** Public mode: an anonymous visitor (no owner session) who may only read. */
export function isAnonymousPublicVisitor(demo: DemoConfig | null, request: Request, now: number = Date.now()): boolean {
    return demo?.access === 'public' && !hasDemoSession(demo, request, now);
}

// ── Sessions ────────────────────────────────────────────────────────────────

const sign = (secret: string, expiresAt: number) => createHmac('sha256', secret).update(`codeatlas-demo-v1.${expiresAt}`).digest('base64url');

export function createSessionToken(secret: string, expiresAt: number): string {
    return `${expiresAt}.${sign(secret, expiresAt)}`;
}

export function isValidSessionToken(secret: string, token: string | undefined, now = Date.now()): boolean {
    if (!token) return false;
    const [expiresRaw, signature, ...rest] = token.split('.');
    if (rest.length > 0 || !expiresRaw || !signature || !/^\d{1,16}$/.test(expiresRaw)) return false;
    const expiresAt = Number(expiresRaw);
    if (expiresAt <= now) return false;
    const expected = Buffer.from(sign(secret, expiresAt));
    const actual = Buffer.from(signature);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Constant-time comparison that does not leak the password's length. */
export function passwordMatches(expected: string, given: string): boolean {
    const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
    return timingSafeEqual(digest(expected), digest(given));
}

export function readCookie(request: Request, name: string): string | undefined {
    for (const part of (request.headers.cookie ?? '').split(';')) {
        const index = part.indexOf('=');
        if (index === -1) continue;
        if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
    }
    return undefined;
}

function setSessionCookie(request: Request, response: Response, value: string, maxAgeSeconds: number) {
    const attributes = [`${DEMO_COOKIE}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
    // Secure whenever the request arrived over HTTPS (behind Render's proxy with `trust proxy`).
    if (request.secure) attributes.push('Secure');
    response.setHeader('Set-Cookie', attributes.join('; '));
}

// ── Rate limiting ───────────────────────────────────────────────────────────

/** A fixed-window counter per key, in memory. */
export function createRateLimiter({ limit, windowMs, now = Date.now }: { limit: number; windowMs: number; now?: () => number }) {
    const windows = new Map<string, { start: number; count: number }>();
    return {
        /** Counts one use; returns seconds to wait when over the limit, otherwise 0. */
        take(key: string): number {
            const time = now();
            if (windows.size > 10_000) {
                for (const [name, window] of windows) if (time - window.start >= windowMs) windows.delete(name);
            }
            let window = windows.get(key);
            if (!window || time - window.start >= windowMs) {
                window = { start: time, count: 0 };
                windows.set(key, window);
            }
            if (window.count >= limit) return Math.max(1, Math.ceil((window.start + windowMs - time) / 1000));
            window.count += 1;
            return 0;
        },
    };
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const tooMany = (message: string, retryAfterSeconds: number) =>
    new HttpError(429, 'rate_limited', message, { retryAfterSeconds });

/** Limits assistant questions per client (IP) and in total per day. */
export function createQuestionLimiter(limits: DemoLimits, now?: () => number): RequestHandler {
    const perClient = createRateLimiter({ limit: limits.questionsPerHourPerClient, windowMs: HOUR, now });
    const total = createRateLimiter({ limit: limits.questionsPerDay, windowMs: DAY, now });
    return (request, response, next) => {
        const clientWait = perClient.take(request.ip ?? 'unknown');
        if (clientWait > 0) {
            response.setHeader('Retry-After', String(clientWait));
            next(tooMany('This demo allows a limited number of questions per hour. Please try again later.', clientWait));
            return;
        }
        const totalWait = total.take('all');
        if (totalWait > 0) {
            response.setHeader('Retry-After', String(totalWait));
            next(tooMany('The demo has reached its daily question limit. Please try again tomorrow.', totalWait));
            return;
        }
        next();
    };
}

/** Decides whether an ingestion may be queued: allowlisted repositories only, a few per day. */
export function createIngestionPolicy(demo: DemoConfig, now?: () => number) {
    const daily = createRateLimiter({ limit: demo.limits.ingestionsPerDay, windowMs: DAY, now });
    const allowed = new Set(demo.ingestAllowlist);
    return (owner: string, repo: string): void => {
        const name = `${owner}/${repo}`.toLowerCase();
        if (!allowed.has(name)) {
            throw new HttpError(
                403,
                'ingestion_not_allowed',
                allowed.size === 0
                    ? 'This demo does not ingest repositories.'
                    : `This demo only analyzes ${[...allowed].join(', ')}.`
            );
        }
        const wait = daily.take('all');
        if (wait > 0) throw tooMany('The demo has reached its daily ingestion limit. Please try again tomorrow.', wait);
    };
}

// ── Routes and gate ─────────────────────────────────────────────────────────

const loginBody = z.object({ password: z.string().min(1).max(1_000) }).strict();

/** `GET/POST/DELETE /demo/session`: check, start and end a demo session. */
export function createDemoRouter(demo: DemoConfig, now: () => number = Date.now): Router {
    const router = Router();
    const attempts = createRateLimiter({ limit: demo.limits.loginAttemptsPer15Minutes, windowMs: 15 * 60 * 1000, now });

    const sessionState = (authenticated: boolean) =>
        demo.access === 'password'
            ? { mode: 'demo', authenticated }
            : { mode: 'public', authenticated, readOnly: !authenticated, ownerSignIn: demo.password !== '' };

    router.get('/demo/session', (request, response) => {
        response.setHeader('Cache-Control', 'no-store');
        response.json(sessionState(hasDemoSession(demo, request, now())));
    });

    router.post('/demo/session', (request, response, next) => {
        // Public mode without an owner password has no sign-in at all.
        if (demo.password === '') {
            next(new HttpError(404, 'route_not_found', 'Route not found.'));
            return;
        }
        const wait = attempts.take(request.ip ?? 'unknown');
        if (wait > 0) {
            response.setHeader('Retry-After', String(wait));
            next(tooMany('Too many sign-in attempts. Please wait and try again.', wait));
            return;
        }
        const parsed = loginBody.safeParse(request.body ?? {});
        if (!parsed.success || !passwordMatches(demo.password, parsed.data.password)) {
            next(new HttpError(401, 'invalid_demo_password', 'That password is not correct.'));
            return;
        }
        const expiresAt = now() + demo.sessionHours * HOUR;
        setSessionCookie(request, response, createSessionToken(demo.sessionSecret, expiresAt), demo.sessionHours * 3600);
        response.setHeader('Cache-Control', 'no-store');
        response.json(sessionState(true));
    });

    router.delete('/demo/session', (request, response) => {
        setSessionCookie(request, response, '', 0);
        response.status(204).end();
    });

    return router;
}

export const READ_ONLY_MESSAGE =
    'This public demo is read-only: it shows a repository CodeAtlas has already analyzed. Run CodeAtlas locally to analyze your own repositories.';

export const OWNER_ONLY_MESSAGE =
    'Assistant conversations are private to the owner of this demo, and AI answers are turned off for visitors.';

const READ_METHODS = new Set(['GET', 'HEAD']);
/**
 * Any path into the assistant's conversations, relative to /api/v1. Express
 * matches routes case-insensitively and ignores a trailing slash, so this
 * does too; the assistant router also guards these routes itself
 * (createConversationGuard), using Express's own path matching.
 */
const CONVERSATION_PATH = /\/conversations(?:\/|$)/i;

const ownerOnly = () => new HttpError(403, 'owner_only', OWNER_ONLY_MESSAGE);

/**
 * Mount after the demo router, under /api/v1.
 *
 * - password mode: every request needs a demo session (401 otherwise).
 * - public mode: every request counts toward a per-client limit; owner
 *   sessions pass; anonymous visitors may only read (GET/HEAD), and never
 *   anything under conversations (403 owner_only); every other anonymous
 *   method is refused (403 read_only_demo).
 */
export function createDemoGate(demo: DemoConfig, now: () => number = Date.now): RequestHandler {
    if (demo.access === 'password') {
        return (request, _response, next) => {
            if (hasDemoSession(demo, request, now())) {
                next();
                return;
            }
            next(new HttpError(401, 'demo_login_required', 'Sign in to the CodeAtlas demo to continue.'));
        };
    }

    const requests = createRateLimiter({ limit: demo.limits.apiRequestsPer10MinutesPerClient, windowMs: 10 * 60 * 1000, now });

    return (request, response, next) => {
        const wait = requests.take(request.ip ?? 'unknown');
        if (wait > 0) {
            response.setHeader('Retry-After', String(wait));
            next(tooMany('Too many requests. Please slow down and try again shortly.', wait));
            return;
        }
        if (hasDemoSession(demo, request, now())) {
            next();
            return;
        }
        if (CONVERSATION_PATH.test(request.path)) {
            next(ownerOnly());
            return;
        }
        if (READ_METHODS.has(request.method)) {
            next();
            return;
        }
        next(new HttpError(403, 'read_only_demo', READ_ONLY_MESSAGE));
    };
}

/**
 * Second, independent layer for the assistant router: refuses anonymous
 * public visitors on every conversation route and method, matched by
 * Express itself, so the conversations stay owner-only even if the gate's
 * path check ever drifted from the routes.
 */
export function createConversationGuard(demo: DemoConfig, now: () => number = Date.now): RequestHandler {
    return (request, _response, next) => {
        next(isAnonymousPublicVisitor(demo, request, now()) ? ownerOnly() : undefined);
    };
}
