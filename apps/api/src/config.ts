/**
 * Server configuration, validated once at startup.
 *
 * Local-first defaults:
 * - The API binds to 127.0.0.1. Listening on any other interface requires
 *   CODEATLAS_ALLOW_NETWORK=true as well as API_HOST.
 * - AI features are off unless CODEATLAS_AI_PROVIDER names an available
 *   provider adapter (`openai`). Unset, empty or `disabled` keeps AI off.
 *
 * Error messages name the offending variable but never echo a secret value.
 */

import { loadDemoConfig, type DemoConfig } from './http/demo-access.js';

export interface OpenAiConfig {
    /** Server-side only: never logged, echoed in errors, or sent to clients. */
    apiKey: string;
    model: string;
}

export interface AiConfig {
    /** Provider adapter name, or null when AI is disabled. */
    provider: AiProviderName | null;
    /** Upper bound for one answer, including streaming. */
    timeoutMs: number;
    /** Set when provider is `openai`. */
    openai: OpenAiConfig | null;
}

export interface ServerConfig {
    port: number;
    host: string;
    allowNetwork: boolean;
    /** Extra host names accepted in the Host header (DNS-rebinding guard). */
    allowedHosts: string[];
    databaseUrl: string;
    shutdownTimeoutMs: number;
    /** Server-side GitHub token for higher rate limits; never sent to clients. */
    githubToken: string | null;
    ai: AiConfig;
    /** Trust X-Forwarded-* from one proxy hop (CODEATLAS_TRUST_PROXY). */
    trustProxy: boolean;
    /** Built web app to serve from this process (CODEATLAS_WEB_DIST), or null. */
    webDistDir: string | null;
    /** Password-protected demo (AUTH_MODE=demo), or null. */
    demo: DemoConfig | null;
}

export class ConfigError extends Error {
    constructor(readonly problems: string[]) {
        super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
        this.name = 'ConfigError';
    }
}

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_AI_TIMEOUT_MS = 60_000;

/** Names of provider adapters compiled into this build. */
export const AVAILABLE_AI_PROVIDERS = ['openai'] as const;
export type AiProviderName = (typeof AVAILABLE_AI_PROVIDERS)[number];

/** Used when OPENAI_MODEL is unset: a small, low-cost model with a long context. */
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4-mini';

const isAiProviderName = (name: string): name is AiProviderName => (AVAILABLE_AI_PROVIDERS as readonly string[]).includes(name);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function isLoopbackHost(host: string): boolean {
    return LOOPBACK_HOSTS.has(host) || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function integer(
    problems: string[],
    name: string,
    raw: string | undefined,
    fallback: number,
    { min, max }: { min: number; max: number }
): number {
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw.trim());
    if (!Number.isInteger(value) || value < min || value > max) {
        problems.push(`${name} must be an integer from ${min} to ${max}.`);
        return fallback;
    }
    return value;
}

function flag(problems: string[], name: string, raw: string | undefined): boolean {
    const value = raw?.trim().toLowerCase();
    if (value === undefined || value === '' || value === 'false') return false;
    if (value === 'true') return true;
    problems.push(`${name} must be "true" or "false".`);
    return false;
}

export function loadServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
    const problems: string[] = [];

    // API_PORT wins; PORT is what hosts such as Render assign.
    const port = env.API_PORT?.trim()
        ? integer(problems, 'API_PORT', env.API_PORT, 4000, { min: 0, max: 65_535 })
        : integer(problems, 'PORT', env.PORT, 4000, { min: 0, max: 65_535 });
    const shutdownTimeoutMs = integer(problems, 'SHUTDOWN_TIMEOUT_MS', env.SHUTDOWN_TIMEOUT_MS, 60_000, {
        min: 1,
        max: 3_600_000,
    });

    const allowNetwork = flag(problems, 'CODEATLAS_ALLOW_NETWORK', env.CODEATLAS_ALLOW_NETWORK);
    const host = env.API_HOST?.trim() || DEFAULT_HOST;
    if (!isLoopbackHost(host) && !allowNetwork) {
        problems.push(
            `API_HOST=${host} is not a loopback address. CodeAtlas is local-first; set CODEATLAS_ALLOW_NETWORK=true to listen on other interfaces deliberately.`
        );
    }

    const allowedHosts = (env.CODEATLAS_ALLOWED_HOSTS ?? '')
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean);
    // Render sets RENDER_EXTERNAL_HOSTNAME (e.g. codeatlas.onrender.com) on every web service.
    const renderHost = env.RENDER_EXTERNAL_HOSTNAME?.trim().toLowerCase();
    if (allowNetwork && renderHost && !allowedHosts.includes(renderHost)) allowedHosts.push(renderHost);
    const invalidHost = allowedHosts.find((host) => !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$|^\[[0-9a-f:.]+\]$/.test(host));
    if (invalidHost !== undefined) {
        problems.push(`CODEATLAS_ALLOWED_HOSTS contains an invalid host name: ${invalidHost}. Use plain host names (no ports, schemes or wildcards), separated by commas.`);
    }
    if (allowNetwork && allowedHosts.length === 0) {
        problems.push(
            'CODEATLAS_ALLOW_NETWORK=true also needs CODEATLAS_ALLOWED_HOSTS: the host names (comma-separated) clients will use to reach the API. Loopback names are always allowed.'
        );
    }

    const databaseUrl = env.DATABASE_URL?.trim() ?? '';
    if (!databaseUrl) problems.push('DATABASE_URL is required.');

    let githubToken: string | null = null;
    const rawToken = env.GITHUB_TOKEN?.trim();
    if (rawToken) {
        // Validate the shape only; the value itself is never echoed.
        if (!/^[A-Za-z0-9_]{20,255}$/.test(rawToken)) {
            problems.push('GITHUB_TOKEN is set but is not a valid GitHub token format.');
        } else {
            githubToken = rawToken;
        }
    }

    const rawProvider = env.CODEATLAS_AI_PROVIDER?.trim().toLowerCase() ?? '';
    let providerName: AiProviderName | null = null;
    if (rawProvider !== '' && rawProvider !== 'disabled') {
        if (isAiProviderName(rawProvider)) {
            providerName = rawProvider;
        } else {
            problems.push(
                // The value is not echoed, in case a secret was pasted into the wrong variable.
                'CODEATLAS_AI_PROVIDER is not an available provider. ' +
                    `Available: ${AVAILABLE_AI_PROVIDERS.join(', ')}; or "disabled" (the default) to keep AI off.`
            );
        }
    }

    let openai: OpenAiConfig | null = null;
    if (providerName === 'openai') {
        const apiKey = env.OPENAI_API_KEY?.trim() ?? '';
        const model = env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL;
        // Shape checks only; the key's value is never echoed.
        if (!apiKey) {
            problems.push('CODEATLAS_AI_PROVIDER=openai needs OPENAI_API_KEY. Set it in .env, or set CODEATLAS_AI_PROVIDER=disabled.');
        } else if (!/^[A-Za-z0-9_-]{20,512}$/.test(apiKey)) {
            problems.push('OPENAI_API_KEY is set but is not a valid OpenAI API key format.');
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model)) {
            problems.push('OPENAI_MODEL must be an OpenAI model id such as gpt-5.4-mini (letters, digits, ".", "_", ":" and "-").');
        }
        openai = { apiKey, model };
    }
    const aiTimeoutMs = integer(problems, 'CODEATLAS_AI_TIMEOUT_MS', env.CODEATLAS_AI_TIMEOUT_MS, DEFAULT_AI_TIMEOUT_MS, {
        min: 1_000,
        max: 600_000,
    });

    // Behind a reverse proxy (Render), client IPs and HTTPS come from X-Forwarded-* headers.
    const trustProxy = flag(problems, 'CODEATLAS_TRUST_PROXY', env.CODEATLAS_TRUST_PROXY);

    // Serve the built web app from this process (one origin for the demo deployment).
    const webDistDir = env.CODEATLAS_WEB_DIST?.trim() || null;

    const demo = loadDemoConfig(env, problems);
    if (demo && !webDistDir) {
        problems.push(
            `AUTH_MODE=${env.AUTH_MODE?.trim()} serves the web app from the API: set CODEATLAS_WEB_DIST to the built apps/web/dist folder.`
        );
    }

    if (problems.length > 0) {
        throw new ConfigError(problems);
    }

    return {
        port,
        host,
        allowNetwork,
        allowedHosts,
        databaseUrl,
        shutdownTimeoutMs,
        githubToken,
        ai: { provider: providerName, timeoutMs: aiTimeoutMs, openai },
        trustProxy,
        webDistDir,
        demo,
    };
}
