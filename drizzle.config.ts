import { config } from 'dotenv';

// quiet: dotenv otherwise prints to stdout, which would corrupt the MCP stdio stream.
config({ quiet: true });
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://payops:payops@localhost:5432/payops',
  },
  strict: true,
});
