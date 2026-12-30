import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getSettlementReport } from '../src/services/index.js';
import { db, makeMerchant, makePayment, makeSettlement, pool, resetDb } from './helpers.js';

beforeEach(resetDb);
afterAll(() => pool.end());

const day = '2026-12-10';
const at = (hh: number) => new Date(`${day}T${String(hh).padStart(2, '0')}:00:00Z`);

async function setupDay() {
  const m = await makeMerchant({ feeBps: 200 });
  // capturedAt is createdAt + 1h in the helper; all three land on Dec 10 (UTC).
  const a = await makePayment(m.id, { amountMinor: 100_000, createdAt: at(1) });
  const b = await makePayment(m.id, { amountMinor: 61_800, createdAt: at(5) });
  const c = await makePayment(m.id, { amountMinor: 40_000, createdAt: at(9) });
  await makePayment(m.id, { amountMinor: 999_900, createdAt: at(10), status: 'failed' }); // never settles
  return { m, a, b, c };
}

describe('getSettlementReport', () => {
  it('matches when the settlement equals our captured payments', async () => {
    const { m } = await setupDay();
    await makeSettlement({
      id: 'stl_ok',
      merchantId: m.id,
      settlementDate: day,
      paymentCount: 3,
      grossMinor: 201_800,
      feeMinor: 4_036,
      refundMinor: 0,
      netMinor: 197_764,
    });

    const r = await getSettlementReport(db, { merchantId: m.id, date: day });
    expect(r.status).toBe('matched');
    expect(r.differences).toEqual([]);
  });

  it('flags a short settlement and points at the payment that is likely missing', async () => {
    const { m, b } = await setupDay();
    // The file left out payment b (₹618).
    await makeSettlement({
      id: 'stl_short',
      merchantId: m.id,
      settlementDate: day,
      paymentCount: 2,
      grossMinor: 140_000,
      feeMinor: 2_800,
      refundMinor: 0,
      netMinor: 137_200,
    });

    const r = await getSettlementReport(db, { merchantId: m.id, date: day });
    expect(r.status).toBe('mismatch');
    expect(r.differences.find((d) => d.field === 'grossMinor')).toMatchObject({
      difference: 61_800,
    });
    expect(r.likelyMissingPayments.map((p) => p.id)).toEqual([b.id]);
  });

  it('says when a day has captured payments but no settlement yet', async () => {
    const { m } = await setupDay();
    const r = await getSettlementReport(db, { merchantId: m.id, date: day });
    expect(r.status).toBe('not_settled_yet');
    expect(r.expected.paymentCount).toBe(3);
  });

  it('rejects an unknown merchant and a badly formed date', async () => {
    await expect(
      getSettlementReport(db, { merchantId: 'mer_nope', date: day }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      getSettlementReport(db, { merchantId: 'mer_nope', date: '10-12-2026' }),
    ).rejects.toThrow();
  });
});
