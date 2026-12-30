import { and, eq, gte, isNotNull, lt } from 'drizzle-orm';
import type { Db } from '../db/create.js';
import { merchants, payments, refunds, settlements } from '../db/schema.js';
import { DomainError } from './errors.js';
import { settlementReportInput, type SettlementReportInput } from './schemas.js';

type Totals = {
  paymentCount: number;
  grossMinor: number;
  feeMinor: number;
  refundMinor: number;
  netMinor: number;
};
const FIELDS = ['paymentCount', 'grossMinor', 'feeMinor', 'refundMinor', 'netMinor'] as const;

/**
 * Reconciles one merchant-day: what our records say the merchant should be paid, against
 * the acquirer's settlement for that day. Days are UTC, matching the seed data.
 *
 * The settlement file has only totals, so when it is short by exactly one payment we list
 * our payments of that exact amount as the likely missing ones. That is a lead for a human
 * or agent to check, not proof.
 */
export async function getSettlementReport(db: Db, rawInput: SettlementReportInput) {
  const { merchantId, date } = settlementReportInput.parse(rawInput);

  const [merchant] = await db.select().from(merchants).where(eq(merchants.id, merchantId));
  if (!merchant)
    throw new DomainError('NOT_FOUND', `No merchant with id ${merchantId}.`, { merchantId });

  const start = new Date(`${date}T00:00:00.000Z`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

  const [captured, dayRefunds, [settlement]] = await Promise.all([
    db
      .select({ id: payments.id, orderRef: payments.orderRef, amountMinor: payments.amountMinor })
      .from(payments)
      .where(
        and(
          eq(payments.merchantId, merchantId),
          isNotNull(payments.capturedAt),
          gte(payments.capturedAt, start),
          lt(payments.capturedAt, end),
        ),
      ),
    db
      .select({ amountMinor: refunds.amountMinor })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(
        and(
          eq(payments.merchantId, merchantId),
          eq(refunds.status, 'succeeded'),
          gte(refunds.createdAt, start),
          lt(refunds.createdAt, end),
        ),
      ),
    db
      .select()
      .from(settlements)
      .where(and(eq(settlements.merchantId, merchantId), eq(settlements.settlementDate, date))),
  ]);

  const gross = captured.reduce((s, p) => s + p.amountMinor, 0);
  const fee = Math.round((gross * merchant.feeBps) / 10_000);
  const refundTotal = dayRefunds.reduce((s, r) => s + r.amountMinor, 0);
  const expected: Totals = {
    paymentCount: captured.length,
    grossMinor: gross,
    feeMinor: fee,
    refundMinor: refundTotal,
    netMinor: gross - fee - refundTotal,
  };

  const base = { merchantId, merchantName: merchant.name, date, expected };

  if (!settlement) {
    const nothingDue = expected.paymentCount === 0 && expected.refundMinor === 0;
    return {
      ...base,
      settled: null,
      status: nothingDue ? ('nothing_to_settle' as const) : ('not_settled_yet' as const),
      differences: [],
      likelyMissingPayments: [],
    };
  }

  const settled: Totals = {
    paymentCount: settlement.paymentCount,
    grossMinor: settlement.grossMinor,
    feeMinor: settlement.feeMinor,
    refundMinor: settlement.refundMinor,
    netMinor: settlement.netMinor,
  };
  const differences = FIELDS.filter((f) => expected[f] !== settled[f]).map((f) => ({
    field: f,
    expected: expected[f],
    settled: settled[f],
    difference: expected[f] - settled[f],
  }));

  const grossGap = expected.grossMinor - settled.grossMinor;
  const likelyMissingPayments =
    expected.paymentCount - settled.paymentCount === 1 && grossGap > 0
      ? captured.filter((p) => p.amountMinor === grossGap)
      : [];

  return {
    ...base,
    settled,
    status: differences.length ? ('mismatch' as const) : ('matched' as const),
    differences,
    likelyMissingPayments,
  };
}
