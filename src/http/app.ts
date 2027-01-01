import {
  createMcpExpressApp,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  type OAuthMetadata,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import type { Express } from 'express';
import type { Db } from '../db/create.js';
import { actorFromAuth } from '../auth/verifier.js';
import { buildServer, SCOPES } from '../mcp/server.js';

export type HttpAppOptions = {
  db: Db;
  /** Public URL of the MCP endpoint, e.g. http://localhost:3000/mcp. Also the token audience. */
  mcpUrl: URL;
  verifier: OAuthTokenVerifier;
  /** The authorization server's metadata (RFC 8414), read from Keycloak at startup. */
  oauthMetadata: OAuthMetadata;
  /** Interface to bind; localhost turns on DNS rebinding protection. */
  host?: string;
  allowedHosts?: string[];
};

/**
 * The remote MCP server. It is an OAuth 2.1 resource server only: Keycloak logs people in and
 * issues tokens; this app checks them.
 *
 * - GET /.well-known/oauth-protected-resource/mcp tells clients which authorization server
 *   to use and which scopes exist (RFC 9728).
 * - /mcp needs `Authorization: Bearer <token>` with audience = mcpUrl and at least
 *   payments:read. No token or a bad one: 401 with a WWW-Authenticate header pointing at the
 *   metadata. Refunds also need payments:write: 403 insufficient_scope otherwise.
 * - Stateless: the 2026-07-28 spec has no sessions, so any instance can serve any request.
 */
export function createHttpApp(opts: HttpAppOptions): Express {
  const { db, mcpUrl, verifier, oauthMetadata } = opts;
  const app = createMcpExpressApp({
    host: opts.host ?? '127.0.0.1',
    allowedHosts: opts.allowedHosts,
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata,
      resourceServerUrl: mcpUrl,
      scopesSupported: [SCOPES.read, SCOPES.write],
      resourceName: 'payops-mcp',
    }),
  );

  const auth = requireBearerAuth({
    verifier,
    requiredScopes: [SCOPES.read],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: mcpUrl,
  });

  const mcp = toNodeHandler(
    createMcpHandler(() => buildServer({ db, actor: actorFromAuth })),
    {
      onerror: (err) => console.error('[payops-mcp] http handler error', err),
    },
  );

  app.all(mcpUrl.pathname, auth, (req, res) => void mcp(req, res, req.body));
  return app;
}
