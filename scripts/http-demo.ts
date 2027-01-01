// Calls the HTTP server the way a remote agent would: get a token from Keycloak with the
// client-credentials grant, then use MCP tools with it.
//
//   npm run http:demo                 # payops-agent, read + write scopes
//   npm run http:demo -- readonly     # payops-readonly: the refund is refused with 403
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const readonly = process.argv.includes('readonly');
const issuer = process.env.OAUTH_ISSUER ?? 'http://localhost:8080/realms/payops';
const mcpUrl = new URL('/mcp', process.env.PUBLIC_URL ?? 'http://localhost:3000');
const clientId = readonly ? 'payops-readonly' : 'payops-agent';
const clientSecret = readonly ? 'dev-readonly-secret' : 'dev-agent-secret'; // dev realm only

const discovery = (await (await fetch(`${issuer}/.well-known/openid-configuration`)).json()) as {
  token_endpoint: string;
};
const tokenRes = await fetch(discovery.token_endpoint, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
    scope: readonly ? 'payments:read' : 'payments:read payments:write',
  }),
});
if (!tokenRes.ok)
  throw new Error(`Token request failed: ${tokenRes.status} ${await tokenRes.text()}`);
const { access_token: token } = (await tokenRes.json()) as { access_token: string };
console.log(`Got a token for ${clientId}.`);

const client = new Client({ name: 'payops-http-demo', version: '1.0.0' });
await client.connect(
  new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }),
);

const { tools } = await client.listTools();
console.log('Tools:', tools.map((t) => t.name).join(', '));

const found = (await client.callTool({
  name: 'search_payments',
  arguments: { orderRef: 'ORD-4812' },
})) as {
  structuredContent: { payments: { id: string; status: string; amount: string }[] };
};
console.log(
  'ORD-4812:',
  found.structuredContent.payments.map((p) => `${p.id} ${p.status} ${p.amount}`),
);

// A duplicate means two captured payments for one order. Refund the newer one, once.
const captured = found.structuredContent.payments.filter((p) => p.status === 'captured');
if (captured.length < 2) {
  console.log('No duplicate left to refund (run npm run seed to reset the demo data).');
} else {
  try {
    const r = (await client.callTool({
      name: 'create_refund',
      arguments: {
        paymentId: captured[0]!.id,
        reason: 'Duplicate charge for ORD-4812',
        idempotencyKey: 'http-demo-ord-4812',
      },
    })) as {
      isError?: boolean;
      content: { text?: string }[];
      structuredContent?: { summary: string; refund: { requestedBy: string } };
    };
    if (r.isError || !r.structuredContent)
      console.log('Refund refused:', r.content.map((c) => c.text).join(' '));
    else
      console.log(
        'Refund:',
        r.structuredContent.summary,
        `(requested by ${r.structuredContent.refund.requestedBy})`,
      );
  } catch (err) {
    // A token without payments:write never reaches the tool: the server answers 403.
    console.log('Refund refused:', String(err));
  }
}
await client.close();
