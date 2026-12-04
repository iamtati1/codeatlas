import type { RequestHandler } from 'express';

/**
 * DNS-rebinding protection for a local-first API.
 *
 * A web page on another origin can make a browser resolve its own host name
 * to 127.0.0.1; requests then reach this API with that foreign name in the
 * Host header. Accepting only known host names (loopback by default, plus
 * explicitly configured names) blocks that, whatever the network binding.
 */

export const LOOPBACK_HOST_NAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]', '::1'];

/** The host name from a Host header, without the port; lower-cased. */
export function hostNameOf(header: string | undefined): string | null {
    if (!header) return null;
    const value = header.trim().toLowerCase();
    if (value.startsWith('[')) {
        const end = value.indexOf(']');
        return end === -1 ? null : value.slice(0, end + 1);
    }
    const colon = value.indexOf(':');
    return colon === -1 ? value : value.slice(0, colon);
}

export function createHostGuard(allowedHosts: readonly string[] = []): RequestHandler {
    const allowed = new Set([...LOOPBACK_HOST_NAMES, ...allowedHosts.map((host) => host.toLowerCase())]);
    return (request, response, next) => {
        const name = hostNameOf(request.headers.host);
        if (name && allowed.has(name)) {
            next();
            return;
        }
        response.status(403).json({
            error: {
                code: 'host_not_allowed',
                message: 'This host name is not allowed. CodeAtlas accepts loopback host names, plus CODEATLAS_ALLOWED_HOSTS when network access is enabled.',
            },
        });
    };
}

/**
 * Conservative headers for a JSON API that is never framed or rendered.
 * (No new dependency; Helmet is unnecessary for this surface.)
 */
export const securityHeaders: RequestHandler = (_request, response, next) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    next();
};
