import { config } from 'dotenv';

// quiet: dotenv otherwise prints to stdout, which would corrupt the MCP stdio stream.
config({ quiet: true });
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from '../src/db/create.js';
import { testDatabaseUrl } from './db-url.js';

export default async function setup() {
  const { db, pool } = createDb(testDatabaseUrl());
  await migrate(db, { migrationsFolder: './drizzle' });
  await pool.end();
}
