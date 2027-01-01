// The HTTP server with real token checks. Tokens are signed here with a throwaway key, the
// same way Keycloak signs them, so the tests need no Keycloak.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createJwtVerifier } from '../src/auth/verifier.js';
import { createHttpApp } from '../src/http/app.js';
import { db, makeMerchant, makePayment, pool, resetDb } from './helpers.js';

const ISSUER = 'http://localhost:8080/realms/payops';
let server: Server;
let mcpUrl: URL;
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256' };

  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  mcpUrl = new URL(`http://127.0.0.1:${port}/mcp`);

  const app = createHttpApp({
    db,
    mcpUrl,
    verifier: createJwtVerifier({
      issuer: ISSUER,
      audience: mcpUrl,
      jwks: createLocalJWKSet({ keys: [jwk] }),
    }),
    oauthMetadata: {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
      token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
      jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
      response_types_supported: ['code'],
    },
  });
  server.on('request', app);
});
beforeEach(resetDb);
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

type TokenOpts = { scope?: string; aud?: string; iss?: string; expiresIn?: string; sub?: string };
async function token({
  scope = 'payments:read',
  aud,
  iss = ISSUER,
  expiresIn = '5m',
  sub = 'agent-42',
}: TokenOpts = {}) {
  return new SignJWT({ scope, azp: 'payops-agent' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(iss)
    .setAudience(aud ?? mcpUrl.href)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(privateKey);
}

async function connect(accessToken: string) {
  const client = new Client({ name: 'http-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    }),
  );
  return client;
}

const post = (headers: Record<string, string> = {}) =>
  fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });

describe('OAuth discovery', () => {
  it('publishes protected resource metadata naming the issuer and scopes', async () => {
    const res = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', mcpUrl));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      resource: mcpUrl.href,
      authorization_servers: [ISSUER],
      scopes_supported: ['payments:read', 'payments:write'],
    });
  });
});

describe('bearer auth on /mcp', () => {
  it('answers 401 with a WWW-Authenticate challenge when there is no token', async () => {
    const res = await post();
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('refuses tokens for another audience, from another issuer, or expired', async () => {
    const bad = [
      await token({ aud: 'https://some-other-api.example.com' }),
      await token({ iss: 'https://evil.example.com/realms/payops' }),
      await token({ expiresIn: '-10m' }),
    ];
    for (const t of bad) {
      const res = await post({ authorization: `Bearer ${t}` });
      expect(res.status).toBe(401);
    }
  });

  it('refuses a valid token that lacks payments:read', async () => {
    const res = await post({ authorization: `Bearer ${await token({ scope: 'profile' })}` });
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('insufficient_scope');
  });

  it('serves tools to a read-only token but will not let it refund', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { orderRef: 'ORD-4812' });
    const client = await connect(await token({ scope: 'payments:read' }));
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(5);
      const found = (await client.callTool({
        name: 'search_payments',
        arguments: { orderRef: 'ORD-4812' },
      })) as {
        structuredContent: { payments: unknown[] };
      };
      expect(found.structuredContent.payments).toHaveLength(1);

      const refund = client.callTool({
        name: 'create_refund',
        arguments: {
          paymentId: p.id,
          reason: 'Duplicate charge',
          idempotencyKey: 'http-readonly-1',
        },
      });
      const err = await refund.catch((e: unknown) => e);
      // The SDK answers 403 insufficient_scope and the client surfaces it as an error.
      expect(String(err)).toMatch(/Insufficient scope: required "payments:write"/);
    } finally {
      await client.close();
    }
    const after = (await db.query.payments.findFirst({ where: (t, { eq }) => eq(t.id, p.id) }))!;
    expect(after.refundedMinor).toBe(0);
  });

  it('lets a token with payments:write refund, and records who did it', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { amountMinor: 50_000 });
    const client = await connect(
      await token({ scope: 'payments:read payments:write', sub: 'ravi' }),
    );
    try {
      const r = (await client.callTool({
        name: 'create_refund',
        arguments: { paymentId: p.id, reason: 'Duplicate charge', idempotencyKey: 'http-write-1' },
      })) as {
        structuredContent: { refund: { requestedBy: string }; payment: { status: string } };
      };
      expect(r.structuredContent.payment.status).toBe('refunded');
      expect(r.structuredContent.refund.requestedBy).toBe('oauth:ravi');
    } finally {
      await client.close();
    }
  });
});
