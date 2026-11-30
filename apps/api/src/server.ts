
import dotenv from 'dotenv';

dotenv.config({ path: '../../.env' });

import { Pool } from 'pg';
import { createApp } from './app.js';
import { loadDevelopmentIdentity } from './http/identity.js';
import { recoverInterruptedJobs } from './services/ingestion-jobs.js';
import { createIngestionRunner } from './services/ingestion-runner.js';
import { createShutdownHandler } from './shutdown.js';

const port = Number(process.env.API_PORT ?? 4000);
const databaseUrl = process.env.DATABASE_URL;
const shutdownTimeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 60_000);

if (!databaseUrl) {
  throw new Error('DATABASE_URL is required.');
}

const pool = new Pool({
  connectionString: databaseUrl,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

const identity = loadDevelopmentIdentity(process.env);

if (identity.enabled) {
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

const runner = createIngestionRunner({ pool });

const app = createApp({
  pool,
  identity: identity.enabled ? identity.identity : null,
  onIngestionQueued: () => runner.wake(),
});

runner.start();

const server = app.listen(port, () => {
  console.log(`CodeAtlas API listening on http://localhost:${port}`);
});

const shutdown = createShutdownHandler({
  closeServer: () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  runner,
  closePool: () => pool.end(),
  exit: (code) => process.exit(code),
  timeoutMs: shutdownTimeoutMs,
});

process.on('SIGINT', (signal) => void shutdown(signal));
process.on('SIGTERM', (signal) => void shutdown(signal));
