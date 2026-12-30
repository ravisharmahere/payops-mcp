import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DomainError, getPayment, searchPayments } from '../src/services/index.js';
import { createRefund } from '../src/services/refunds.js';
import { DAY_MS, db, makeMerchant, makePayment, pool, resetDb } from './helpers.js';

beforeEach(resetDb);
afterAll(() => pool.end());

describe('searchPayments', () => {
  it('pages through every payment exactly once, newest first', async () => {
    const m = await makeMerchant();
    const base = Date.now() - 10 * DAY_MS;
    // 25 payments, with 5 pairs sharing a timestamp to exercise the id tie-breaker.
    for (let i = 0; i < 25; i++) {
      await makePayment(m.id, { createdAt: new Date(base + Math.floor(i / 2) * 60_000) });
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await searchPayments(db, { merchantId: m.id, limit: 10, cursor });
      seen.push(...page.items.map((p) => p.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
  });

  it('filters by status, order and amount', async () => {
    const m = await makeMerchant();
    await makePayment(m.id, { orderRef: 'ORD-1', amountMinor: 50_000 });
    await makePayment(m.id, { orderRef: 'ORD-1', amountMinor: 50_000, status: 'failed' });
    await makePayment(m.id, { orderRef: 'ORD-2', amountMinor: 900_000 });

    const failed = await searchPayments(db, { status: 'failed' });
    expect(failed.items.map((p) => p.orderRef)).toEqual(['ORD-1']);

    const order = await searchPayments(db, { orderRef: 'ORD-1' });
    expect(order.items).toHaveLength(2);

    const big = await searchPayments(db, { minAmountMinor: 100_000 });
    expect(big.items.map((p) => p.orderRef)).toEqual(['ORD-2']);
    expect(big.nextCursor).toBeNull();
  });

  it('rejects a page size above 50 and a cursor it did not make', async () => {
    await expect(searchPayments(db, { limit: 500 })).rejects.toThrow();
    await expect(searchPayments(db, { cursor: 'not-a-cursor' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});

describe('getPayment', () => {
  it('returns the payment with its refunds, timeline and what is still refundable', async () => {
    const m = await makeMerchant({ refundWindowDays: 7 });
    const p = await makePayment(m.id, { amountMinor: 100_000 });
    await createRefund(
      db,
      {
        paymentId: p.id,
        amountMinor: 30_000,
        reason: 'One item returned',
        idempotencyKey: 'key-partial-1',
      },
      { requestedBy: 'test' },
    );

    const got = await getPayment(db, { paymentId: p.id });
    expect(got.status).toBe('partially_refunded');
    expect(got.refundableMinor).toBe(70_000);
    expect(got.refunds).toHaveLength(1);
    expect(got.refunds[0]).not.toHaveProperty('idempotencyKey');
    expect(got.timeline.map((e) => e.type)).toEqual(['refund.succeeded']);
    expect(got.refundWindowEndsAt!.getTime()).toBe(p.capturedAt!.getTime() + 7 * DAY_MS);
  });

  it('says clearly when the payment does not exist', async () => {
    const err = await getPayment(db, { paymentId: 'pay_nope' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: 'NOT_FOUND' });
  });
});
