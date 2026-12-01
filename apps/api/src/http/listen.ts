import type { Server } from 'node:http';
import type { Express } from 'express';

/**
 * Starts the HTTP server on an explicit host. Express's `listen(port)` with
 * no host binds every interface; CodeAtlas always passes the configured
 * host (127.0.0.1 unless network access was deliberately enabled).
 */
export function listen(app: Express, { host, port }: { host: string; port: number }): Promise<Server> {
    return new Promise((resolve, reject) => {
        const server = app.listen(port, host);
        server.once('listening', () => resolve(server));
        server.once('error', reject);
    });
}
