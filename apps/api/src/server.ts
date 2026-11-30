
import dotenv from 'dotenv';

dotenv.config({ path: '../../.env' });
import cors from 'cors';
import express from 'express';
import { Pool } from 'pg';

const app = express();
const port = Number(process.env.API_PORT ?? 4000);
const webOrigin = process.env.WEB_ORIGIN ?? 'http://localhost:5173';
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

app.use(cors({ origin: webOrigin }));
app.use(express.json({ limit: '1mb' }));

// API liveness check
app.get('/api/health', (_request, response) => {
  response.status(200).json({
    status: 'ok',
    service: 'codeatlas-api',
    timestamp: new Date().toISOString(),
  });
});

// Database connectivity check
app.get('/api/health/database', async (_request, response) => {
  try {
    const result = await pool.query(
      'SELECT current_database() AS database'
    );

    response.status(200).json({
      status: 'ok',
      service: 'codeatlas-database',
      database: result.rows[0].database,
    });
  } catch (error) {
    console.error('Database health check failed:', error);

    response.status(503).json({
      status: 'error',
      service: 'codeatlas-database',
      message: 'Database connection unavailable.',
    });
  }
});

app.get('/api/v1', (_request, response) => {
  response.status(200).json({
    name: 'CodeAtlas API',
    version: '0.1.0',
    message: 'Foundation scaffold is running.',
  });
});

app.listen(port, () => {
  console.log(`CodeAtlas API listening on http://localhost:${port}`);
});

