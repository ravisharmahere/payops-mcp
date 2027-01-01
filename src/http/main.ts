// Remote MCP server over Streamable HTTP, with Keycloak as the authorization server.
//
//   PUBLIC_URL   where clients reach this server (default http://localhost:3000)
//   OAUTH_ISSUER Keycloak realm URL (default http://localhost:8080/realms/payops)
import { OAuthMetadataSchema } from './oauth-metadata.js';
import { createRemoteJWKSet } from 'jose';
import { createJwtVerifier } from '../auth/verifier.js';
import { db, pool } from '../db/client.js';
import { createHttpApp } from './app.js';

const publicUrl = new URL(process.env.PUBLIC_URL ?? 'http://localhost:3000');
const mcpUrl = new URL('/mcp', publicUrl);
const issuer = process.env.OAUTH_ISSUER ?? 'http://localhost:8080/realms/payops';
const port = Number(process.env.PORT ?? publicUrl.port ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';

// Read the authorization server's metadata once at startup (OpenID discovery).
const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
const res = await fetch(discoveryUrl).catch(() => null);
if (!res?.ok) {
  console.error(
    `[payops-mcp] could not read ${discoveryUrl}. Is Keycloak up? (docker compose up -d keycloak)`,
  );
  process.exit(1);
}
const oauthMetadata = OAuthMetadataSchema.parse(await res.json());

const app = createHttpApp({
  db,
  mcpUrl,
  oauthMetadata,
  host,
  allowedHosts: process.env.ALLOWED_HOSTS?.split(','),
  verifier: createJwtVerifier({
    issuer: oauthMetadata.issuer,
    audience: mcpUrl,
    jwks: createRemoteJWKSet(new URL(oauthMetadata.jwks_uri)),
  }),
});

const server = app.listen(port, host, () => {
  console.error(
    `[payops-mcp] MCP over HTTP at ${mcpUrl.href}, tokens from ${oauthMetadata.issuer}`,
  );
});

async function shutdown() {
  server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
