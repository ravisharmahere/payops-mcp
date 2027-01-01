# payops-mcp

An MCP server that lets AI agents search payments, explain failures and issue safe refunds against a Postgres payments backend.

> Work in progress. Days 1 to 4 of 7: database, service layer, the MCP server over stdio, and remote HTTP with OAuth. Rate limits and audit logging arrive on Day 5.

## Quick start

```bash
cp .env.example .env
npm install
npm run db:up        # Postgres 16 in Docker (docker compose up -d keycloak adds auth)
npm run db:migrate   # create tables
npm run seed         # ~500 fake payments over the last 30 days
npm test             # service and MCP tests against the payops_test database
npm run build        # compile the server to dist/
```

## Connect it to Claude

The server speaks MCP over stdio, so the client starts it as a child process. Run `npm run build` first, and use the full path to this folder.

**Claude Code:**

```bash
claude mcp add payops -e DATABASE_URL=postgres://payops:payops@localhost:5432/payops -- node /full/path/to/payops-mcp/dist/mcp/stdio.js
```

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "payops": {
      "command": "node",
      "args": ["/full/path/to/payops-mcp/dist/mcp/stdio.js"],
      "env": { "DATABASE_URL": "postgres://payops:payops@localhost:5432/payops" }
    }
  }
}
```

**MCP Inspector:** `npm run inspect` opens the Inspector in your browser with the server attached.

Then try: _"A customer on order ORD-4812 says they were charged twice. Check, and refund the duplicate."_

## Remote access over HTTP (OAuth)

The same server runs over Streamable HTTP for agents that aren't on your machine. It is an OAuth 2.1 _resource server_: Keycloak issues the tokens, and this server only checks them.

```bash
docker compose up -d keycloak   # local authorization server with a ready-made realm
npm run http                    # MCP at http://localhost:3000/mcp
npm run http:demo               # get a token and call the tools as a remote agent
npm run http:demo -- readonly   # same with a read-only client: the refund is refused
```

How a request is checked:

1. No token, or a bad one: `401` with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`, where clients learn which authorization server to use and which scopes exist (RFC 9728).
2. The token's signature is checked against Keycloak's public keys (JWKS), with its issuer and expiry.
3. Its audience must be this server's URL (`http://localhost:3000/mcp`). A token Keycloak issued for another API is refused, and the caller's token is never forwarded anywhere.
4. It needs `payments:read` for anything, and `create_refund` also needs `payments:write`: a read-only token gets `403 insufficient_scope` before the tool runs.
5. The refund records who asked for it (`oauth:<user or service account>`).

The server is stateless, as the 2026-07-28 MCP spec intends: no sessions, so any instance behind a load balancer can serve any request.

The Keycloak realm (`keycloak/payops-realm.json`) creates two machine clients, `payops-agent` (read, plus `payments:write` when it asks) and `payops-readonly`, and adds the audience to their tokens. Their secrets are dev-only values. To get a token by hand:

```bash
curl -s http://localhost:8080/realms/payops/protocol/openid-connect/token \
  -d grant_type=client_credentials -d client_id=payops-agent -d client_secret=dev-agent-secret \
  -d scope="payments:read payments:write"
```

Not done yet: interactive browser login for MCP clients such as Claude, which needs client registration the clients and Keycloak agree on.

## What the agent can use

| Name                             | Kind     | Does                                                                                    | Changes data |
| -------------------------------- | -------- | --------------------------------------------------------------------------------------- | ------------ |
| `search_payments`                | Tool     | Filter payments; cursor pages of up to 50                                               | No           |
| `get_payment`                    | Tool     | One payment with refunds, timeline and refundable amount                                | No           |
| `create_refund`                  | Tool     | Full or partial refund with an idempotency key; marked destructive so clients ask first | Yes          |
| `get_settlement_report`          | Tool     | Reconcile one merchant-day and name the likely missing payment                          | No           |
| `list_merchants`                 | Tool     | Merchant ids, fees and refund windows                                                   | No           |
| `payops://merchants/{id}`        | Resource | Merchant profile and refund policy                                                      | No           |
| `payops://docs/payment-statuses` | Resource | What each status and failure code means                                                 | No           |
| `investigate_failed_payment`     | Prompt   | Walks the agent through a failed payment, without refunding                             | No           |

Every tool has a zod input and output schema, so clients get typed `structuredContent`, and amounts come with a formatted copy (`₹12,499.00`). Business errors come back as tool errors the model can act on (`REFUND_NOT_ALLOWED: Only ₹700.00 of this payment can still be refunded.`); unexpected errors are logged to stderr and the model gets a generic message, so stack traces and SQL never leak.

Over stdio there is no OAuth: the MCP spec says stdio servers take credentials from the environment, and the person who started the client is the caller (`PAYOPS_ACTOR`, default `local-stdio`, is recorded on refunds).

The seed prints three planted cases the demo uses: a duplicate card charge (order `ORD-4812`), a UPI payment that expired and was retried (`ORD-5120`), and a settlement file that is missing one payment.

## Data model

| Table            | Holds                                                                     |
| ---------------- | ------------------------------------------------------------------------- |
| `merchants`      | Merchant, fee in basis points, refund window                              |
| `payments`       | One row per payment attempt; money in paise; status, method, failure code |
| `payment_events` | Timeline per payment (created, authorized, captured, failed, refunded)    |
| `refunds`        | Refunds with a unique idempotency key                                     |
| `settlements`    | What the acquirer paid out per merchant per day                           |
| `audit_log`      | One row per agent tool call (filled from Day 5)                           |

Design choices:

- **Money as integers in minor units.** No floats anywhere near money.
- **The database enforces the rules too.** Check constraints stop a refund total above the payment amount, and a unique index stops a second refund with the same idempotency key, even if application code has a bug.
- **Indexes match the queries the tools will run**, such as newest payments per merchant with a stable tie-breaker for cursor pagination.

## Service layer

All business logic lives in `src/services`, as plain functions that take a database handle. The MCP tools (Day 3) only validate input, call one of these and shape the result, so the logic is tested without MCP.

| Function              | Does                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `searchPayments`      | Filters by merchant, status, method, order, email, amount and date; newest first; keyset cursor pagination, at most 50 a page  |
| `getPayment`          | One payment with merchant, refunds, event timeline, refundable amount and refund window end                                    |
| `createRefund`        | Full or partial refund with an idempotency key; safe under retries and concurrent calls                                        |
| `getSettlementReport` | Compares one merchant-day's captured payments and refunds with the acquirer's settlement, and names the likely missing payment |

How `createRefund` stays safe:

1. It locks the payment row (`SELECT ... FOR UPDATE`) so two refunds on one payment run one after the other.
2. It checks the idempotency key after taking the lock, so a retry that waited sees the first refund and returns it.
3. It checks status, refund window and remaining amount, then writes the refund, the new total and an event in one transaction.
4. The database backs this up: a unique index on the key and a check that refunds never exceed the payment.

The tests prove it: 5 parallel full refunds produce exactly one, and the same request sent twice at once refunds once. Remove the row lock and both tests fail.

Input schemas (zod) sit in `src/services/schemas.ts` so the MCP tools can reuse them.

## Scripts

| Script                                  | Does                                                      |
| --------------------------------------- | --------------------------------------------------------- |
| `npm run db:up`                         | Start Postgres with Docker Compose                        |
| `npm run db:generate`                   | Generate a SQL migration after editing `src/db/schema.ts` |
| `npm run db:migrate`                    | Apply migrations                                          |
| `npm run seed`                          | Wipe and reseed dev data                                  |
| `npm run typecheck` / `lint` / `format` | Code checks                                               |

## License

MIT
