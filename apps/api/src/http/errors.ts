
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';

/**
 * An error with an HTTP status and a stable, machine-readable code. Every
 * API error response has the shape `{ error: { code, message, details? } }`.
 */
export class HttpError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly details?: unknown
    ) {
        super(message);
        this.name = 'HttpError';
    }
}

/**
 * Express 4 does not catch rejected promises from async handlers; this
 * forwards them to the error middleware.
 */
export function asyncHandler(
    handler: (request: Request, response: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
    return (request, response, next) => {
        handler(request, response, next).catch(next);
    };
}

/** Parses request input, turning validation failures into 400 responses. */
export function parseRequest<Schema extends z.ZodType>(schema: Schema, input: unknown): z.infer<Schema> {
    const result = schema.safeParse(input);

    if (!result.success) {
        throw new HttpError(
            400,
            'invalid_request',
            'The request is invalid.',
            result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
        );
    }

    return result.data;
}

export const apiNotFoundHandler: RequestHandler = (_request, response) => {
    response.status(404).json({ error: { code: 'route_not_found', message: 'Route not found.' } });
};

export function createErrorHandler(log: Pick<Console, 'error'> = console): ErrorRequestHandler {
    return (error, _request, response, next) => {
        if (response.headersSent) {
            next(error);
            return;
        }

        if (error instanceof HttpError) {
            response.status(error.status).json({
                error: {
                    code: error.code,
                    message: error.message,
                    ...(error.details === undefined ? {} : { details: error.details }),
                },
            });
            return;
        }

        // Other client errors reported by express.json(): fixed messages,
        // never the parser's own text.
        const bodyError = BODY_PARSER_ERRORS[(error as { type?: string }).type ?? ''];
        if (bodyError) {
            response.status(bodyError.status).json({ error: { code: bodyError.code, message: bodyError.message } });
            return;
        }

        // Malformed JSON bodies, reported by express.json().
        if ((error as { type?: string }).type === 'entity.parse.failed') {
            response.status(400).json({ error: { code: 'invalid_json', message: 'The request body is not valid JSON.' } });
            return;
        }

        // Name, code and a short message only: never the full object, which
        // can carry request bodies, SQL parameters, stacks or provider text.
        log.error('Unhandled API error:', describeError(error));
        response.status(500).json({ error: { code: 'internal_error', message: 'An unexpected error occurred.' } });
    };
}

const MAX_LOGGED_MESSAGE = 200;

/** express.json() error types that are the client's fault (by body-parser `type`). */
const BODY_PARSER_ERRORS: Record<string, { status: number; code: string; message: string }> = {
    'entity.too.large': { status: 413, code: 'payload_too_large', message: 'The request body is too large.' },
    'encoding.unsupported': { status: 415, code: 'unsupported_encoding', message: 'The request body encoding is not supported.' },
    'charset.unsupported': { status: 415, code: 'unsupported_charset', message: 'The request body character set is not supported.' },
    'request.aborted': { status: 400, code: 'request_aborted', message: 'The request was aborted before its body was received.' },
    'request.size.invalid': { status: 400, code: 'invalid_request_size', message: 'The request body size does not match its Content-Length.' },
};

/** A bounded, single-line summary of an unknown error, safe for logs. */
export function describeError(error: unknown): string {
    if (!(error instanceof Error)) return `non-error value (${typeof error})`;
    const code = (error as { code?: unknown }).code;
    const message = error.message.replace(/\s+/g, ' ').trim();
    const short = message.length > MAX_LOGGED_MESSAGE ? `${message.slice(0, MAX_LOGGED_MESSAGE)}…` : message;
    return `${error.name}${typeof code === 'string' || typeof code === 'number' ? ` [${code}]` : ''}: ${short}`;
}
