
import dotenv from 'dotenv';

dotenv.config({ path: '../../.env' });

import { Pool } from 'pg';
import { createApp } from './app.js';

const port = Number(process.env.API_PORT ?? 4000);
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL is required.');
}

const pool = new Pool({
  connectionString: databaseUrl,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

const app = createApp({ pool });

const server = app.listen(port, () => {
  console.log(`CodeAtlas API listening on http://localhost:${port}`);
});

async function shutdown() {
  console.log('Shutting down CodeAtlas API...');

  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);


