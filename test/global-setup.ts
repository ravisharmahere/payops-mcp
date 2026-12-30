import 'dotenv/config';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from '../src/db/create.js';
import { testDatabaseUrl } from './db-url.js';

export default async function setup() {
  const { db, pool } = createDb(testDatabaseUrl());
  await migrate(db, { migrationsFolder: './drizzle' });
  await pool.end();
}
