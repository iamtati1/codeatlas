import 'dotenv/config';
import cors from 'cors';
import express from 'express';

const app = express();
const port = Number(process.env.API_PORT ?? 4000);
const webOrigin = process.env.WEB_ORIGIN ?? 'http://localhost:5173';

app.use(cors({ origin: webOrigin }));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_request, response) => {
  response.status(200).json({
    status: 'ok',
    service: 'codeatlas-api',
    timestamp: new Date().toISOString(),
  });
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
