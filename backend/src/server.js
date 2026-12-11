import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import apiRouter from './routes/api.js';
import debugRouter from './routes/debug.js';
import { pool } from './db/pool.js';

dotenv.config();

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32 || /replace|change-this/i.test(process.env.JWT_SECRET)) {
  console.error('[config] JWT_SECRET must be set to a random value of at least 32 characters.');
  process.exit(1);
}
if (!process.env.ROBOT_API_KEY || process.env.ROBOT_API_KEY.length < 20 || /replace|change-this|set_the_same/i.test(process.env.ROBOT_API_KEY)) {
  console.error('[config] ROBOT_API_KEY must be set to a separate random value of at least 20 characters.');
  process.exit(1);
}

const app = express();
const port = Number(process.env.PORT || 3000);
const origins = (process.env.CORS_ORIGIN || 'http://localhost:5173')
  .split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);

app.disable('x-powered-by');
// Render terminates public HTTPS at its edge proxy and forwards HTTP internally.
// Trust one proxy hop so request IP/protocol metadata is interpreted correctly.
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    // ESP32 requests have no Origin header; browser origins must match the allowlist.
    if (!origin || origins.includes(origin.replace(/\/+$/, ''))) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Robot-Key', 'X-Robot-Id'],
  maxAge: 86400,
  credentials: false,
}));
app.use(express.json({ limit: '256kb' }));
app.use('/api/auth/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false }));

app.get('/api/health', async (_req, res, next) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'packbot-api', timestamp: new Date().toISOString() });
  } catch (error) { next(error); }
});
app.use('/api', debugRouter);
app.use('/api', apiRouter);
app.use((_req, res) => res.status(404).json({ message: 'Endpoint not found.' }));
app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  if (error.code === '23505') return res.status(409).json({ message: 'A record with that unique value already exists.' });
  if (error.code === '23503') return res.status(409).json({ message: 'This record is currently referenced by another record.' });
  if (error.code === '23514' || error.code === 'P0001') return res.status(400).json({ message: error.message });
  const status = Number(error.status) || 500;
  if (status >= 500) console.error('[api]', error);
  res.status(status).json({ message: status >= 500 ? 'An unexpected server error occurred.' : error.message });
});

const server = app.listen(port, '0.0.0.0', () => {
  console.log(`[api] PackBot API listening on http://0.0.0.0:${port}`);
});

async function shutdown(signal) {
  console.log(`[api] ${signal} received; shutting down.`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
