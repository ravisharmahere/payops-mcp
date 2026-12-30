import { and, asc, desc, eq, gte, lt, lte, or, type SQL } from 'drizzle-orm';
import type { Db } from '../db/create.js';
import { merchants, paymentEvents, payments, refunds } from '../db/schema.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { DomainError } from './errors.js';
import { getPaymentInput, searchPaymentsInput, type SearchPaymentsInput } from './schemas.js';

// What an agent sees for a payment in a list: enough to pick one, nothing more.
const listColumns = {
  id: payments.id,
  merchantId: payments.merchantId,
  orderRef: payments.orderRef,
  amountMinor: payments.amountMinor,
  refundedMinor: payments.refundedMinor,
  currency: payments.currency,
  status: payments.status,
  method: payments.method,
  failureCode: payments.failureCode,
  customerEmail: payments.customerEmail,
  createdAt: payments.createdAt,
};

export async function searchPayments(db: Db, rawInput: SearchPaymentsInput) {
  const input = searchPaymentsInput.parse(rawInput);
  const where: (SQL | undefined)[] = [
    input.merchantId ? eq(payments.merchantId, input.merchantId) : undefined,
    input.status ? eq(payments.status, input.status) : undefined,
    input.method ? eq(payments.method, input.method) : undefined,
    input.orderRef ? eq(payments.orderRef, input.orderRef) : undefined,
    input.customerEmail ? eq(payments.customerEmail, input.customerEmail.toLowerCase()) : undefined,
    input.minAmountMinor ? gte(payments.amountMinor, input.minAmountMinor) : undefined,
    input.maxAmountMinor ? lte(payments.amountMinor, input.maxAmountMinor) : undefined,
    input.from ? gte(payments.createdAt, new Date(input.from)) : undefined,
    input.to ? lt(payments.createdAt, new Date(input.to)) : undefined,
  ];

  if (input.cursor) {
    // Rows strictly after the last one we returned, in (createdAt desc, id desc) order.
    const c = decodeCursor(input.cursor);
    const at = new Date(c.createdAt);
    where.push(
      or(lt(payments.createdAt, at), and(eq(payments.createdAt, at), lt(payments.id, c.id))),
    );
  }

  // Fetch one extra row to know whether another page exists, without a COUNT(*).
  const rows = await db
    .select(listColumns)
    .from(payments)
    .where(and(...where))
    .orderBy(desc(payments.createdAt), desc(payments.id))
    .limit(input.limit + 1);

  const items = rows.slice(0, input.limit);
  const last = items.at(-1);
  const nextCursor =
    rows.length > input.limit && last
      ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
      : null;

  return { items, nextCursor };
}

export async function getPayment(db: Db, rawInput: { paymentId: string }) {
  const { paymentId } = getPaymentInput.parse(rawInput);

  const [row] = await db
    .select({
      payment: payments,
      merchantName: merchants.name,
      refundWindowDays: merchants.refundWindowDays,
    })
    .from(payments)
    .innerJoin(merchants, eq(merchants.id, payments.merchantId))
    .where(eq(payments.id, paymentId));
  if (!row) throw new DomainError('NOT_FOUND', `No payment with id ${paymentId}.`, { paymentId });

  const [paymentRefunds, events] = await Promise.all([
    db
      .select()
      .from(refunds)
      .where(eq(refunds.paymentId, paymentId))
      .orderBy(asc(refunds.createdAt)),
    db
      .select({ type: paymentEvents.type, data: paymentEvents.data, at: paymentEvents.createdAt })
      .from(paymentEvents)
      .where(eq(paymentEvents.paymentId, paymentId))
      .orderBy(asc(paymentEvents.createdAt), asc(paymentEvents.id)),
  ]);

  const p = row.payment;
  const refundableMinor =
    p.status === 'captured' || p.status === 'partially_refunded'
      ? p.amountMinor - p.refundedMinor
      : 0;

  return {
    ...p,
    merchantName: row.merchantName,
    refundableMinor,
    refundWindowEndsAt: p.capturedAt
      ? new Date(p.capturedAt.getTime() + row.refundWindowDays * 24 * 60 * 60 * 1000)
      : null,
    refunds: paymentRefunds.map(({ idempotencyKey: _key, ...r }) => r), // keys stay server-side
    timeline: events,
  };
}
