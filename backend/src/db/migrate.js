import dotenv from 'dotenv';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';

dotenv.config();
const here = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(here, '../../database/schema.sql');

try {
  const schema = await fs.readFile(schemaPath, 'utf8');
  await pool.query(schema);
  console.log('[database] Schema applied successfully.');
} catch (error) {
  console.error('[database] Migration failed:', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
