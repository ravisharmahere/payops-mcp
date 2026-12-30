import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createRefund } from '../src/services/index.js';
import { sumRefunds } from '../src/services/refunds.js';
import { DAY_MS, db, makeMerchant, makePayment, pool, resetDb } from './helpers.js';

beforeEach(resetDb);
afterAll(() => pool.end());

const ctx = { requestedBy: 'agent-test' };
const req = (paymentId: string, idempotencyKey: string, amountMinor?: number) => ({
  paymentId,
  idempotencyKey,
  amountMinor,
  reason: 'Duplicate charge for the same order',
});

describe('createRefund', () => {
  it('refunds the full remaining amount when no amount is given', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { amountMinor: 1_249_900 });

    const r = await createRefund(db, req(p.id, 'key-full-0001'), ctx);
    expect(r.replayed).toBe(false);
    expect(r.refund.amountMinor).toBe(1_249_900);
    expect(r.payment.status).toBe('refunded');
  });

  it('allows partial refunds up to the payment amount, then refuses more', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { amountMinor: 100_000 });

    await createRefund(db, req(p.id, 'key-part-0001', 60_000), ctx);
    const second = await createRefund(db, req(p.id, 'key-part-0002', 40_000), ctx);
    expect(second.payment).toMatchObject({ status: 'refunded', refundedMinor: 100_000 });

    await expect(createRefund(db, req(p.id, 'key-part-0003', 1), ctx)).rejects.toMatchObject({
      code: 'REFUND_NOT_ALLOWED',
    });
  });

  it('refuses to refund more than what is left', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { amountMinor: 100_000 });
    await expect(createRefund(db, req(p.id, 'key-over-0001', 100_001), ctx)).rejects.toMatchObject({
      code: 'REFUND_NOT_ALLOWED',
      details: { refundableMinor: 100_000 },
    });
  });

  it('returns the same refund when retried with the same key, and refunds only once', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { amountMinor: 100_000 });

    const first = await createRefund(db, req(p.id, 'key-retry-0001', 25_000), ctx);
    const retry = await createRefund(db, req(p.id, 'key-retry-0001', 25_000), ctx);

    expect(retry.replayed).toBe(true);
    expect(retry.refund.id).toBe(first.refund.id);
    const [{ total }] = (await sumRefunds(db, p.id)) as [{ total: number }];
    expect(total).toBe(25_000);
  });

  it('rejects a reused key that asks for something different', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { amountMinor: 100_000 });
    await createRefund(db, req(p.id, 'key-reuse-0001', 25_000), ctx);
    await expect(createRefund(db, req(p.id, 'key-reuse-0001', 30_000), ctx)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });

  it('refuses failed, authorized-only and already refunded payments', async () => {
    const m = await makeMerchant();
    const failed = await makePayment(m.id, { status: 'failed' });
    const authorized = await makePayment(m.id, { status: 'authorized' });
    const done = await makePayment(m.id);
    await createRefund(db, req(done.id, 'key-done-0001'), ctx);

    for (const [id, key] of [
      [failed.id, 'key-st-0001'],
      [authorized.id, 'key-st-0002'],
      [done.id, 'key-st-0003'],
    ] as const) {
      await expect(createRefund(db, req(id, key), ctx)).rejects.toMatchObject({
        code: 'REFUND_NOT_ALLOWED',
      });
    }
  });

  it("refuses once the merchant's refund window has passed", async () => {
    const m = await makeMerchant({ refundWindowDays: 7 });
    const p = await makePayment(m.id, { createdAt: new Date(Date.now() - 8 * DAY_MS) });
    await expect(createRefund(db, req(p.id, 'key-late-0001'), ctx)).rejects.toMatchObject({
      code: 'REFUND_NOT_ALLOWED',
    });
  });

  it('never over-refunds when two agents refund the same payment at once', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { amountMinor: 100_000 });

    // 5 parallel full refunds with different keys: exactly one may win.
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => createRefund(db, req(p.id, `key-race-000${i}`), ctx)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [{ total }] = (await sumRefunds(db, p.id)) as [{ total: number }];
    expect(total).toBe(100_000);
  });

  it('refunds once when the same request is sent twice at the same moment', async () => {
    const m = await makeMerchant();
    const p = await makePayment(m.id, { amountMinor: 100_000 });

    const [a, b] = await Promise.all([
      createRefund(db, req(p.id, 'key-double-0001', 10_000), ctx),
      createRefund(db, req(p.id, 'key-double-0001', 10_000), ctx),
    ]);
    expect(a.refund.id).toBe(b.refund.id);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    const [{ total }] = (await sumRefunds(db, p.id)) as [{ total: number }];
    expect(total).toBe(10_000);
  });
});
