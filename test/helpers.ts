import { config } from 'dotenv';

// quiet: dotenv otherwise prints to stdout, which would corrupt the MCP stdio stream.
config({ quiet: true });
import { sql } from 'drizzle-orm';
import { createDb } from '../src/db/create.js';
import { merchants, payments, settlements, type NewPayment } from '../src/db/schema.js';
import { testDatabaseUrl } from './db-url.js';

export const { db, pool } = createDb(testDatabaseUrl());

export const DAY_MS = 24 * 60 * 60 * 1000;
let n = 0;
const nextId = (prefix: string) => `${prefix}_test${String(++n).padStart(6, '0')}`;

export async function resetDb() {
  await db.execute(
    sql`TRUNCATE audit_log, settlements, refunds, payment_events, payments, merchants RESTART IDENTITY CASCADE`,
  );
}

export async function makeMerchant(over: Partial<typeof merchants.$inferInsert> = {}) {
  const [m] = await db
    .insert(merchants)
    .values({
      id: nextId('mer'),
      name: 'Test Shop',
      category: 'test',
      feeBps: 200,
      refundWindowDays: 30,
      ...over,
    })
    .returning();
  return m!;
}

/** A captured payment by default, captured one hour after createdAt. */
export async function makePayment(merchantId: string, over: Partial<NewPayment> = {}) {
  const createdAt = over.createdAt ?? new Date(Date.now() - DAY_MS);
  const status = over.status ?? 'captured';
  const [p] = await db
    .insert(payments)
    .values({
      id: nextId('pay'),
      merchantId,
      orderRef: `ORD-${n}`,
      amountMinor: 100_000,
      status,
      method: 'card',
      customerEmail: 'buyer@example.com',
      createdAt,
      capturedAt: status === 'captured' ? new Date(createdAt.getTime() + 60 * 60 * 1000) : null,
      failureCode: status === 'failed' ? 'card_declined' : null,
      failureMessage: status === 'failed' ? 'Declined' : null,
      ...over,
    })
    .returning();
  return p!;
}

export async function makeSettlement(over: typeof settlements.$inferInsert) {
  await db.insert(settlements).values(over);
}
