// Seeds about 500 fake payments over the last 30 days, plus a few planted cases that the
// MCP demo uses: a duplicate charge, a failed-then-retried UPI payment and a settlement
// that doesn't match our records. Safe to re-run: it wipes the tables first (dev only).
import { faker } from '@faker-js/faker';
import { sql } from 'drizzle-orm';
import { db, pool } from '../src/db/client.js';
import {
  auditLog,
  merchants,
  paymentEvents,
  payments,
  refunds,
  settlements,
  type Merchant,
  type NewPayment,
} from '../src/db/schema.js';

faker.seed(42);

const PAYMENT_COUNT = 500;
const DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date();

const id = (prefix: string) =>
  `${prefix}_${faker.string.alphanumeric({ length: 14, casing: 'mixed' })}`;
const rupees = (min: number, max: number) => faker.number.int({ min, max }) * 100; // whole rupees, in paise
const utcDate = (d: Date) => d.toISOString().slice(0, 10);
const addMs = (d: Date, ms: number) => new Date(d.getTime() + ms);

type Method = NewPayment['method'];
const FAILURES: Record<Method, { code: string; message: string }[]> = {
  card: [
    { code: 'card_declined', message: 'The issuing bank declined the card.' },
    { code: 'insufficient_funds', message: 'The card has insufficient funds.' },
    { code: 'expired_card', message: 'The card has expired.' },
    { code: 'authentication_failed', message: 'The customer failed 3-D Secure authentication.' },
  ],
  upi: [
    {
      code: 'upi_collect_expired',
      message: 'The customer did not approve the UPI request in time.',
    },
    { code: 'upi_pin_incorrect', message: 'The customer entered an incorrect UPI PIN.' },
    { code: 'upi_bank_unavailable', message: "The customer's bank was unavailable." },
  ],
  netbanking: [{ code: 'bank_timeout', message: 'The bank did not respond in time.' }],
  wallet: [{ code: 'wallet_insufficient_balance', message: 'The wallet balance was too low.' }],
};

// ---------- merchants ----------
const merchantSpecs = [
  { name: 'Chai Point Express', category: 'food_delivery', min: 99, max: 900 },
  { name: 'Kalaa Handloom', category: 'apparel', min: 499, max: 8_000 },
  { name: 'PixelKart Electronics', category: 'electronics', min: 999, max: 25_000 },
  { name: 'MediQuick Pharmacy', category: 'pharmacy', min: 150, max: 3_000 },
  { name: 'Yatra Lite Travels', category: 'travel', min: 1_200, max: 18_000 },
  { name: 'ShikshaPro Courses', category: 'education', min: 499, max: 12_000 },
  { name: 'GreenBasket Grocery', category: 'grocery', min: 200, max: 4_000 },
  { name: 'FitPulse Gym', category: 'fitness', min: 999, max: 6_000 },
];

const merchantRows: Merchant[] = merchantSpecs.map((m) => ({
  id: id('mer'),
  name: m.name,
  category: m.category,
  feeBps: faker.helpers.arrayElement([180, 200, 220, 250]),
  refundWindowDays: faker.helpers.arrayElement([7, 15, 30]),
  createdAt: addMs(now, -400 * DAY_MS),
}));
const rangeFor = (merchantId: string) =>
  merchantSpecs[merchantRows.findIndex((m) => m.id === merchantId)]!;

// ---------- payments ----------
type EventRow = typeof paymentEvents.$inferInsert;
type RefundRow = typeof refunds.$inferInsert;

const paymentRows: NewPayment[] = [];
const eventRows: EventRow[] = [];
const refundRows: RefundRow[] = [];

function makePayment(opts: {
  merchant: Merchant;
  createdAt: Date;
  amountMinor?: number;
  orderRef?: string;
  method?: Method;
  email?: string;
  outcome?: 'captured' | 'failed' | 'authorized';
  failure?: { code: string; message: string };
}): NewPayment {
  const method: Method =
    opts.method ??
    faker.helpers.weightedArrayElement([
      { value: 'upi', weight: 50 },
      { value: 'card', weight: 30 },
      { value: 'netbanking', weight: 10 },
      { value: 'wallet', weight: 10 },
    ]);
  const range = rangeFor(opts.merchant.id);
  const recent = now.getTime() - opts.createdAt.getTime() < 2 * DAY_MS;
  const outcome =
    opts.outcome ??
    faker.helpers.weightedArrayElement([
      { value: 'captured' as const, weight: 85 },
      { value: 'failed' as const, weight: 10 },
      { value: recent ? ('authorized' as const) : ('captured' as const), weight: 5 },
    ]);
  const failure =
    outcome === 'failed' ? (opts.failure ?? faker.helpers.arrayElement(FAILURES[method])) : null;
  const authorizedAt = addMs(opts.createdAt, faker.number.int({ min: 2_000, max: 40_000 }));
  const capturedAt =
    outcome === 'captured'
      ? addMs(authorizedAt, faker.number.int({ min: 1_000, max: 120_000 }))
      : null;

  const p: NewPayment = {
    id: id('pay'),
    merchantId: opts.merchant.id,
    orderRef: opts.orderRef ?? `ORD-${faker.number.int({ min: 10_000, max: 99_999 })}`,
    amountMinor: opts.amountMinor ?? rupees(range.min, range.max),
    currency: 'INR',
    status: outcome,
    method,
    failureCode: failure?.code ?? null,
    failureMessage: failure?.message ?? null,
    customerEmail: opts.email ?? faker.internet.email().toLowerCase(),
    refundedMinor: 0,
    createdAt: opts.createdAt,
    capturedAt,
  };

  eventRows.push({
    paymentId: p.id,
    type: 'payment.created',
    data: { method },
    createdAt: opts.createdAt,
  });
  if (failure) {
    eventRows.push({
      paymentId: p.id,
      type: 'payment.failed',
      data: { code: failure.code },
      createdAt: authorizedAt,
    });
  } else {
    eventRows.push({
      paymentId: p.id,
      type: 'payment.authorized',
      data: {},
      createdAt: authorizedAt,
    });
    if (capturedAt)
      eventRows.push({
        paymentId: p.id,
        type: 'payment.captured',
        data: {},
        createdAt: capturedAt,
      });
  }
  paymentRows.push(p);
  return p;
}

function addRefund(p: NewPayment, amountMinor: number, reason: string, at: Date) {
  const r: RefundRow = {
    id: id('rfd'),
    paymentId: p.id,
    amountMinor,
    reason,
    status: 'succeeded',
    idempotencyKey: `seed-${faker.string.uuid()}`,
    requestedBy: 'seed',
    createdAt: at,
  };
  refundRows.push(r);
  p.refundedMinor = (p.refundedMinor ?? 0) + amountMinor;
  p.status = p.refundedMinor === p.amountMinor ? 'refunded' : 'partially_refunded';
  eventRows.push({
    paymentId: p.id,
    type: 'refund.succeeded',
    data: { refundId: r.id, amountMinor },
    createdAt: at,
  });
}

for (let i = 0; i < PAYMENT_COUNT; i++) {
  const createdAt = addMs(now, -faker.number.int({ min: 10 * 60_000, max: DAYS * DAY_MS }));
  const p = makePayment({ merchant: faker.helpers.arrayElement(merchantRows), createdAt });

  // About 6% of captured payments older than a day get a refund, a third of them partial.
  const oldEnough = p.capturedAt && now.getTime() - p.capturedAt.getTime() > DAY_MS;
  if (oldEnough && faker.number.float() < 0.06) {
    const partial = faker.number.float() < 0.33;
    const amount = partial ? Math.round((p.amountMinor * 0.4) / 100) * 100 : p.amountMinor;
    const at = addMs(p.capturedAt!, faker.number.int({ min: 2 * 60 * 60_000, max: DAY_MS }));
    addRefund(
      p,
      amount,
      partial ? 'Item returned from a multi-item order' : 'Customer cancelled the order',
      at,
    );
  }
}

// ---------- planted demo cases ----------
const [shop, , electronics] = merchantRows as [Merchant, Merchant, Merchant];

// 1. Duplicate charge: the customer was charged twice for one order, 90 seconds apart.
const dupAt = addMs(now, -2 * DAY_MS - 3 * 60 * 60_000);
const dupEmail = 'aarav.mehta@example.com';
const dup1 = makePayment({
  merchant: electronics,
  createdAt: dupAt,
  amountMinor: 1_249_900,
  orderRef: 'ORD-4812',
  method: 'card',
  email: dupEmail,
  outcome: 'captured',
});
const dup2 = makePayment({
  merchant: electronics,
  createdAt: addMs(dupAt, 90_000),
  amountMinor: 1_249_900,
  orderRef: 'ORD-4812',
  method: 'card',
  email: dupEmail,
  outcome: 'captured',
});

// 2. UPI request expired, then the customer retried and paid.
const retryAt = addMs(now, -1 * DAY_MS - 5 * 60 * 60_000);
const failedUpi = makePayment({
  merchant: shop,
  createdAt: retryAt,
  amountMinor: 34_900,
  orderRef: 'ORD-5120',
  method: 'upi',
  email: 'priya.nair@example.com',
  outcome: 'failed',
  failure: FAILURES.upi[0],
});
makePayment({
  merchant: shop,
  createdAt: addMs(retryAt, 4 * 60_000),
  amountMinor: 34_900,
  orderRef: 'ORD-5120',
  method: 'upi',
  email: 'priya.nair@example.com',
  outcome: 'captured',
});

// 3. A payment the acquirer's settlement file leaves out (planted below), 5 days ago at noon UTC.
const gapDay = new Date(`${utcDate(addMs(now, -5 * DAY_MS))}T12:00:00Z`);
const missing = makePayment({
  merchant: shop,
  createdAt: gapDay,
  amountMinor: 61_800,
  orderRef: 'ORD-4377',
  method: 'upi',
  outcome: 'captured',
});

// ---------- settlements (T+1, by UTC day) ----------
const settlementRows: (typeof settlements.$inferInsert)[] = [];
const today = utcDate(now);
let mismatch: { merchant: string; date: string; missingPaymentId: string } | null = null;

for (const m of merchantRows) {
  const byDay = new Map<string, { count: number; gross: number; refund: number; ids: string[] }>();
  const day = (d: string) => {
    if (!byDay.has(d)) byDay.set(d, { count: 0, gross: 0, refund: 0, ids: [] });
    return byDay.get(d)!;
  };
  for (const p of paymentRows) {
    if (p.merchantId !== m.id || !p.capturedAt) continue;
    const d = day(utcDate(p.capturedAt));
    d.count++;
    d.gross += p.amountMinor;
    d.ids.push(p.id!);
  }
  for (const r of refundRows) {
    const p = paymentRows.find((x) => x.id === r.paymentId)!;
    if (p.merchantId === m.id) day(utcDate(r.createdAt!)).refund += r.amountMinor;
  }
  for (const [date, d] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
    if (date >= today) continue; // today's money settles tomorrow
    let { count, gross } = d;
    if (d.ids.includes(missing.id!)) {
      count -= 1;
      gross -= missing.amountMinor;
      mismatch = { merchant: m.name, date, missingPaymentId: missing.id! };
    }
    const fee = Math.round((gross * m.feeBps) / 10_000);
    settlementRows.push({
      id: id('stl'),
      merchantId: m.id,
      settlementDate: date,
      paymentCount: count,
      grossMinor: gross,
      feeMinor: fee,
      refundMinor: d.refund,
      netMinor: gross - fee - d.refund,
      createdAt: addMs(new Date(`${date}T00:00:00Z`), DAY_MS + 6 * 60 * 60_000),
    });
  }
}

// ---------- write ----------
const chunk = <T>(xs: T[], n = 200) =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

await db.transaction(async (tx) => {
  await tx.execute(
    sql`TRUNCATE audit_log, settlements, refunds, payment_events, payments, merchants RESTART IDENTITY CASCADE`,
  );
  await tx.insert(merchants).values(merchantRows);
  for (const c of chunk(paymentRows)) await tx.insert(payments).values(c);
  for (const c of chunk(refundRows)) await tx.insert(refunds).values(c);
  for (const c of chunk(eventRows)) await tx.insert(paymentEvents).values(c);
  for (const c of chunk(settlementRows)) await tx.insert(settlements).values(c);
});

const counts = await db.execute<{ status: string; n: number }>(
  sql`SELECT status, count(*)::int AS n FROM ${payments} GROUP BY status ORDER BY n DESC`,
);
void auditLog; // created by the migration, filled from Day 5

console.log(
  `Seeded ${merchantRows.length} merchants, ${paymentRows.length} payments, ${refundRows.length} refunds, ${eventRows.length} events, ${settlementRows.length} settlements.`,
);
console.table(counts.rows);
console.log('Demo cases:');
console.log(`  Duplicate charge  ORD-4812 at ${electronics.name}: ${dup1.id} and ${dup2.id}`);
console.log(
  `  Failed then paid  ORD-5120 at ${shop.name}: failed ${failedUpi.id} (upi_collect_expired)`,
);
if (mismatch)
  console.log(
    `  Settlement gap    ${mismatch.merchant} on ${mismatch.date}: missing ${mismatch.missingPaymentId}`,
  );

await pool.end();
