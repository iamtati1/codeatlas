
import dotenv from 'dotenv';

dotenv.config({ path: '../../.env' });

import { createApp } from './app.js';
import { createDatabasePool } from './database/pool.js';
import { ConfigError, loadServerConfig, type ServerConfig } from './config.js';
import { loadDevelopmentIdentity } from './http/identity.js';
import { listen } from './http/listen.js';
import { recoverInterruptedAnswers } from './services/ai/conversations.js';
import { createAiRuntime } from './services/ai/runtime.js';
import { seedDemoRepositories } from './services/demo-seed.js';
import { configureGitHub } from './services/github.js';
import { recoverInterruptedJobs } from './services/ingestion-jobs.js';
import { createIngestionRunner } from './services/ingestion-runner.js';
import { createShutdownHandler } from './shutdown.js';

let config: ServerConfig;
try {
  config = loadServerConfig(process.env);
} catch (error) {
  // ConfigError messages name variables but never include secret values.
  console.error(error instanceof ConfigError ? error.message : 'Invalid configuration.');
  process.exit(1);
}

const pool = createDatabasePool({ connectionString: config.databaseUrl });

configureGitHub({ token: config.githubToken });

// The public demo acts as one demo user behind the demo password; otherwise
// the development identity seam applies (local development only).
const identity: ReturnType<typeof loadDevelopmentIdentity> = config.demo
  ? { enabled: true, identity: { email: config.demo.email } }
  : loadDevelopmentIdentity(process.env);

if (config.demo?.access === 'public') {
  console.warn(
    'Public read-only demo enabled (AUTH_MODE=public): anyone can read the demo data without a password; ' +
      'writes need the owner password' +
      (config.demo.password ? '' : ' (none set: writes are off)') +
      '. This is NOT per-user authentication.'
  );
  console.log('Assistant conversations are owner-only; AI answers are off for anonymous visitors.');
} else if (config.demo) {
  console.warn(
    'Password-protected demo enabled (AUTH_MODE=demo): everyone with the demo password shares one demo user. ' +
      'This is NOT per-user authentication.'
  );
}
if (config.demo) {
  console.log(
    config.demo.ingestAllowlist.length > 0
      ? `Demo ingestion is limited to: ${config.demo.ingestAllowlist.join(', ')}.`
      : 'Demo ingestion is disabled (CODEATLAS_INGEST_ALLOWLIST is empty).'
  );
} else if (identity.enabled) {
  console.warn(
    `Development identity enabled for ${identity.identity.email}. ` +
      'This is NOT authentication and must never be used in production.'
  );
} else if (process.env.AUTH_MODE) {
  console.warn(`Development identity disabled: ${identity.reason}`);
}

// Single-process runner: any job still `running` belongs to a previous
// process that stopped before finishing it.
const recovery = await recoverInterruptedJobs(pool);

if (recovery.jobs.length > 0) {
  console.warn(
    `Marked ${recovery.jobs.length} interrupted ingestion job(s), ` +
      `${recovery.analysisRuns.length} analysis run(s), and ` +
      `${recovery.repositories.length} repository status(es) as failed.`
  );
}

const interruptedAnswers = await recoverInterruptedAnswers(pool);
if (interruptedAnswers > 0) {
  console.warn(`Marked ${interruptedAnswers} interrupted answer(s) as failed.`);
}

const runner = createIngestionRunner({ pool });

const app = createApp({
  pool,
  identity: identity.enabled ? identity.identity : null,
  onIngestionQueued: () => runner.wake(),
  allowedHosts: config.allowedHosts,
  // null unless CODEATLAS_AI_PROVIDER selects a provider (see config.ts).
  ai: createAiRuntime(config.ai),
  demo: config.demo,
  trustProxy: config.trustProxy,
  webDistDir: config.webDistDir,
});

if (config.demo?.seed) {
  const queued = await seedDemoRepositories(pool, { email: config.demo.email, repositories: config.demo.ingestAllowlist });
  if (queued.length > 0) console.log(`Demo seed: queued ingestion of ${queued.join(', ')}.`);
}

runner.start();

const server = await listen(app, { host: config.host, port: config.port });
const bound = server.address();
const boundHost = typeof bound === 'object' && bound ? bound.address : config.host;
console.log(`CodeAtlas API listening on http://${boundHost.includes(':') ? `[${boundHost}]` : boundHost}:${config.port}`);
if (config.allowNetwork) {
  console.warn(
    config.demo?.access === 'public'
      ? 'CODEATLAS_ALLOW_NETWORK=true: the API accepts connections from other machines; /api/v1 is read-only without the owner password.'
      : config.demo
      ? 'CODEATLAS_ALLOW_NETWORK=true: the API accepts connections from other machines; the demo password gates /api/v1.'
      : 'CODEATLAS_ALLOW_NETWORK=true: the API accepts connections from other machines. The development identity is not authentication.'
  );
}
if (config.webDistDir) console.log(`Serving the web app from ${config.webDistDir}.`);
console.log(config.githubToken ? 'GitHub requests are authenticated with GITHUB_TOKEN.' : 'GitHub requests are unauthenticated (60 per hour). Set GITHUB_TOKEN for higher limits.');
console.log(
  config.ai.openai
    ? `AI provider: openai (model ${config.ai.openai.model}). Retrieved repository source is sent to OpenAI to answer questions.`
    : 'AI features are disabled (no provider configured).'
);

const shutdown = createShutdownHandler({
  closeServer: () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  runner,
  closePool: () => pool.end(),
  exit: (code) => process.exit(code),
  timeoutMs: config.shutdownTimeoutMs,
});

process.on('SIGINT', (signal) => void shutdown(signal));
process.on('SIGTERM', (signal) => void shutdown(signal));
