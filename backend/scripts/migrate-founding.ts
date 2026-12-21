import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { applyFoundingMigrations, foundingPool } from '../src/founding-db.js';

const url = process.env.FOUNDING_MIGRATION_DATABASE_URL;
if (!url) throw new Error('Set FOUNDING_MIGRATION_DATABASE_URL to an explicitly reviewed database target.');
const pool = foundingPool(url);
try {
  await applyFoundingMigrations(pool, (id) => readFile(new URL(`../migrations/${id}.sql`, import.meta.url), 'utf8'));
  console.log('Founding schema migrations applied. No feature flags changed.');
} catch {
  console.error('Founding migrations failed. Check the target and permissions; the transaction rolled back.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
