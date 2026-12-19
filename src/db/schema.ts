import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  char,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// Money is always stored in minor units (paise for INR) as integers.
// Never use floats for money: 0.1 + 0.2 !== 0.3.
const money = (name: string) => bigint(name, { mode: 'number' });

export const paymentStatus = pgEnum('payment_status', [
  'authorized', // card/UPI approved, money not captured yet
  'captured', // money taken from the customer
  'failed', // declined or errored; see failure_code
  'partially_refunded',
  'refunded',
]);

export const paymentMethod = pgEnum('payment_method', ['card', 'upi', 'netbanking', 'wallet']);

export const refundStatus = pgEnum('refund_status', ['pending', 'succeeded', 'failed']);

export const auditOutcome = pgEnum('audit_outcome', ['ok', 'error', 'denied']);

export const merchants = pgTable('merchants', {
  id: text('id').primaryKey(), // mer_xxx
  name: text('name').notNull(),
  category: text('category').notNull(),
  // Fee charged per payment, in basis points (200 = 2%).
  feeBps: integer('fee_bps').notNull(),
  // Refunds are allowed only this many days after capture.
  refundWindowDays: integer('refund_window_days').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const payments = pgTable(
  'payments',
  {
    id: text('id').primaryKey(), // pay_xxx
    merchantId: text('merchant_id')
      .notNull()
      .references(() => merchants.id),
    orderRef: text('order_ref').notNull(), // the merchant's own order number
    amountMinor: money('amount_minor').notNull(),
    currency: char('currency', { length: 3 }).notNull().default('INR'),
    status: paymentStatus('status').notNull(),
    method: paymentMethod('method').notNull(),
    failureCode: text('failure_code'),
    failureMessage: text('failure_message'),
    customerEmail: text('customer_email').notNull(),
    // Running total of succeeded refunds, kept in the same transaction as the refund row.
    refundedMinor: money('refunded_minor').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
  },
  (t) => [
    check('amount_positive', sql`${t.amountMinor} > 0`),
    check(
      'refund_within_amount',
      sql`${t.refundedMinor} >= 0 AND ${t.refundedMinor} <= ${t.amountMinor}`,
    ),
    check('failure_has_code', sql`(${t.status} = 'failed') = (${t.failureCode} IS NOT NULL)`),
    // Serves search_payments: newest first per merchant, with a stable tie-breaker for cursors.
    index('payments_merchant_created_idx').on(t.merchantId, t.createdAt.desc(), t.id.desc()),
    index('payments_status_created_idx').on(t.status, t.createdAt.desc()),
    index('payments_order_ref_idx').on(t.merchantId, t.orderRef),
  ],
);

export const paymentEvents = pgTable(
  'payment_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    paymentId: text('payment_id')
      .notNull()
      .references(() => payments.id),
    type: text('type').notNull(), // payment.authorized, payment.captured, refund.succeeded...
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('payment_events_payment_idx').on(t.paymentId, t.createdAt)],
);

export const refunds = pgTable(
  'refunds',
  {
    id: text('id').primaryKey(), // rfd_xxx
    paymentId: text('payment_id')
      .notNull()
      .references(() => payments.id),
    amountMinor: money('amount_minor').notNull(),
    reason: text('reason').notNull(),
    status: refundStatus('status').notNull(),
    // Same key twice = same refund returned, never a second refund.
    idempotencyKey: text('idempotency_key').notNull(),
    requestedBy: text('requested_by').notNull(), // token subject or "seed"
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('refund_amount_positive', sql`${t.amountMinor} > 0`),
    uniqueIndex('refunds_idempotency_key_idx').on(t.idempotencyKey),
    index('refunds_payment_idx').on(t.paymentId),
  ],
);

// What the acquirer says it paid the merchant for one day. Reconciliation compares this
// against our own captured payments for that day.
export const settlements = pgTable(
  'settlements',
  {
    id: text('id').primaryKey(), // stl_xxx
    merchantId: text('merchant_id')
      .notNull()
      .references(() => merchants.id),
    settlementDate: date('settlement_date', { mode: 'string' }).notNull(),
    paymentCount: integer('payment_count').notNull(),
    grossMinor: money('gross_minor').notNull(),
    feeMinor: money('fee_minor').notNull(),
    refundMinor: money('refund_minor').notNull(),
    netMinor: money('net_minor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('settlements_merchant_date_idx').on(t.merchantId, t.settlementDate)],
);

// One row per tool call, written by the MCP layer (Day 5).
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actor: text('actor').notNull(),
    tool: text('tool').notNull(),
    args: jsonb('args').$type<Record<string, unknown>>().notNull(),
    outcome: auditOutcome('outcome').notNull(),
    error: text('error'),
    durationMs: integer('duration_ms').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_created_idx').on(t.createdAt.desc())],
);

export type Merchant = typeof merchants.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;
export type Refund = typeof refunds.$inferSelect;
export type Settlement = typeof settlements.$inferSelect;
