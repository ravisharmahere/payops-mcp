import 'dotenv/config';
import { createDb } from './create.js';

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error('DATABASE_URL is not set. Copy .env.example to .env first.');
}

export const { db, pool } = createDb(url);
export type { Db } from './create.js';
