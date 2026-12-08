import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type Express, type RequestHandler } from 'express';

/**
 * Serves the built web app (apps/web/dist) from the API process, so a demo
 * deployment is one origin: the session cookie stays first-party and no
 * cross-origin requests are needed. Local development keeps using Vite.
 *
 * API responses keep their own `default-src 'none'` policy; pages get one
 * that allows only this origin, plus the Google Fonts stylesheet and font
 * files the design uses.
 */
export const WEB_CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self'",
    // React `style` attributes and the Google Fonts stylesheet.
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join('; ');

const webHeaders: RequestHandler = (_request, response, next) => {
    response.setHeader('Content-Security-Policy', WEB_CONTENT_SECURITY_POLICY);
    next();
};

export function serveWebApp(app: Express, directory: string): void {
    const root = path.resolve(directory);
    const index = path.join(root, 'index.html');
    if (!existsSync(index)) {
        throw new Error(`CODEATLAS_WEB_DIST has no index.html (${root}). Build the web app first: npm run build -w @codeatlas/web`);
    }

    // Hashed assets can be cached for a long time; index.html must not be.
    app.use(
        webHeaders,
        express.static(root, {
            index: false,
            setHeaders: (response, file) => {
                response.setHeader('Cache-Control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
            },
        })
    );

    // Client-side routes (/repositories/…, /graph) all load the single page.
    app.get(/^(?!\/api(?:\/|$)).*/, webHeaders, (_request, response) => {
        response.setHeader('Cache-Control', 'no-cache');
        response.sendFile(index);
    });
}
