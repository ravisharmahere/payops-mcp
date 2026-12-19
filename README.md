# payops-mcp

An MCP server that lets AI agents search payments, explain failures and issue safe refunds against a Postgres payments backend.

> Work in progress. Day 1 of 7: project setup, database schema and seed data. MCP tools arrive on Day 3.

## Quick start

```bash
cp .env.example .env
npm install
npm run db:up        # Postgres 16 in Docker
npm run db:migrate   # create tables
npm run seed         # ~500 fake payments over the last 30 days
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
