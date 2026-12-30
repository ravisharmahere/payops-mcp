import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/create.js';
import { merchants, paymentEvents, payments, refunds, type Refund } from '../db/schema.js';
import { DomainError } from './errors.js';
import { formatInr } from './money.js';
import { createRefundInput, type CreateRefundInput } from './schemas.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const newRefundId = () => `rfd_${randomBytes(8).toString('hex')}`;

export type RefundResult = {
  refund: Omit<Refund, 'idempotencyKey'>;
  payment: { id: string; status: string; amountMinor: number; refundedMinor: number };
  /** true when this idempotency key was already used: nothing new happened. */
  replayed: boolean;
};

/**
 * Refunds a captured payment, fully or partly. Safe to call twice with the same
 * idempotency key, and safe when two agents refund the same payment at the same moment.
 *
 * Order matters:
 * 1. Lock the payment row (SELECT ... FOR UPDATE). A second refund on the same payment
 *    waits here until the first commits, so both can't read the same "refundable" amount.
 * 2. Only then look up the idempotency key. After waiting for the lock we see the first
 *    request's committed refund, so a retry returns it instead of refunding twice.
 * 3. Check status, refund window and amount, then write the refund, the new running total
 *    and an event in the same transaction: all or nothing.
 *
 * There is no real gateway, so refunds succeed at once. With one, the refund would start as
 * "pending" and a webhook would settle it.
 */
export async function createRefund(
  db: Db,
  rawInput: CreateRefundInput,
  ctx: { requestedBy: string; now?: Date },
): Promise<RefundResult> {
  const input = createRefundInput.parse(rawInput);
  const now = ctx.now ?? new Date();

  try {
    return await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ payment: payments, refundWindowDays: merchants.refundWindowDays })
        .from(payments)
        .innerJoin(merchants, eq(merchants.id, payments.merchantId))
        .where(eq(payments.id, input.paymentId))
        .for('update', { of: payments });
      if (!locked) {
        throw new DomainError('NOT_FOUND', `No payment with id ${input.paymentId}.`, {
          paymentId: input.paymentId,
        });
      }
      const p = locked.payment;

      const [existing] = await tx
        .select()
        .from(refunds)
        .where(eq(refunds.idempotencyKey, input.idempotencyKey));
      if (existing) return replay(existing, input, p);

      if (p.status !== 'captured' && p.status !== 'partially_refunded') {
        throw new DomainError(
          'REFUND_NOT_ALLOWED',
          p.status === 'refunded'
            ? 'This payment is already fully refunded.'
            : `Only captured payments can be refunded; this one is ${p.status}.`,
          { paymentId: p.id, status: p.status },
        );
      }

      const windowEnds = new Date(p.capturedAt!.getTime() + locked.refundWindowDays * DAY_MS);
      if (now > windowEnds) {
        throw new DomainError(
          'REFUND_NOT_ALLOWED',
          `The merchant's ${locked.refundWindowDays}-day refund window ended on ${windowEnds.toISOString().slice(0, 10)}.`,
          { paymentId: p.id, windowEndsAt: windowEnds.toISOString() },
        );
      }

      const refundable = p.amountMinor - p.refundedMinor;
      const amount = input.amountMinor ?? refundable;
      if (amount > refundable) {
        throw new DomainError(
          'REFUND_NOT_ALLOWED',
          `Only ${formatInr(refundable)} of this payment can still be refunded.`,
          { paymentId: p.id, refundableMinor: refundable, requestedMinor: amount },
        );
      }

      const [refund] = await tx
        .insert(refunds)
        .values({
          id: newRefundId(),
          paymentId: p.id,
          amountMinor: amount,
          reason: input.reason,
          status: 'succeeded',
          idempotencyKey: input.idempotencyKey,
          requestedBy: ctx.requestedBy,
          createdAt: now,
        })
        .returning();

      const refundedMinor = p.refundedMinor + amount;
      const status = refundedMinor === p.amountMinor ? 'refunded' : 'partially_refunded';
      await tx.update(payments).set({ refundedMinor, status }).where(eq(payments.id, p.id));
      await tx.insert(paymentEvents).values({
        paymentId: p.id,
        type: 'refund.succeeded',
        data: { refundId: refund!.id, amountMinor: amount, requestedBy: ctx.requestedBy },
        createdAt: now,
      });

      const { idempotencyKey: _key, ...publicRefund } = refund!;
      return {
        refund: publicRefund,
        payment: { id: p.id, status, amountMinor: p.amountMinor, refundedMinor },
        replayed: false,
      };
    });
  } catch (err) {
    // Same key used at the same moment on two *different* payments: the row locks don't
    // overlap, so the unique index is what catches it.
    if (isUniqueViolation(err, 'refunds_idempotency_key_idx')) {
      throw new DomainError(
        'IDEMPOTENCY_CONFLICT',
        'This idempotency key was already used for another refund.',
      );
    }
    throw err;
  }
}

function replay(
  existing: Refund,
  input: { paymentId: string; amountMinor?: number | undefined },
  p: { id: string; status: string; amountMinor: number; refundedMinor: number },
): RefundResult {
  const sameRequest =
    existing.paymentId === input.paymentId &&
    (input.amountMinor === undefined || input.amountMinor === existing.amountMinor);
  if (!sameRequest) {
    throw new DomainError(
      'IDEMPOTENCY_CONFLICT',
      'This idempotency key was already used for a different refund. Use a new key for a new refund.',
      { refundId: existing.id },
    );
  }
  const { idempotencyKey: _key, ...publicRefund } = existing;
  return {
    refund: publicRefund,
    payment: {
      id: p.id,
      status: p.status,
      amountMinor: p.amountMinor,
      refundedMinor: p.refundedMinor,
    },
    replayed: true,
  };
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  // node-postgres errors carry the SQLSTATE code; drizzle may wrap them in `cause`.
  for (let e: unknown = err; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const pg = e as { code?: string; constraint?: string };
    if (pg.code === '23505' && pg.constraint === constraint) return true;
  }
  return false;
}

// Exported for tests: total refunded per payment, straight from the refunds table.
export const sumRefunds = (db: Db, paymentId: string) =>
  db
    .select({
      total: sql<number>`coalesce(sum(${refunds.amountMinor}), 0)::bigint`.mapWith(Number),
    })
    .from(refunds)
    .where(eq(refunds.paymentId, paymentId));
