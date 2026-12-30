# payops-mcp

An MCP server that lets AI agents search payments, explain failures and issue safe refunds against a Postgres payments backend.

> Work in progress. Days 1 and 2 of 7: database, seed data and the service layer with tests. MCP tools arrive on Day 3.

## Quick start

```bash
cp .env.example .env
npm install
npm run db:up        # Postgres 16 in Docker
npm run db:migrate   # create tables
npm run seed         # ~500 fake payments over the last 30 days
npm test             # service tests against the payops_test database
```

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
