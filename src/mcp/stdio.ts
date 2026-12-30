// Entry point for local MCP clients (Claude Desktop, Claude Code, MCP Inspector).
// Over stdio the client starts this process, so the person at the keyboard is the caller:
// there is no OAuth here (the MCP spec says stdio servers take credentials from the
// environment). Remote access with tokens comes with the HTTP transport on Day 4.
//
// stdout carries the protocol, so log only to stderr.
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { db, pool } from '../db/client.js';
import { buildServer } from './server.js';

const actor = process.env.PAYOPS_ACTOR ?? 'local-stdio';

const handle = serveStdio(() => buildServer({ db, actor }), {
  onerror: (err) => console.error('[payops-mcp] transport error', err),
});

async function shutdown() {
  await handle.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
console.error(`[payops-mcp] ready on stdio as ${actor}`);
