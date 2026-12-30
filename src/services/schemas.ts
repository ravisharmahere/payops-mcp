import { z } from 'zod';

// Input schemas live next to the services so the MCP tools (Day 3) can reuse them as their
// inputSchema: one definition, validated in one place.
const minor = z.number().int().positive().describe('Amount in paise (₹1 = 100)');
const day = z.iso.date().describe('A date as YYYY-MM-DD');

export const paymentStatusSchema = z.enum([
  'authorized',
  'captured',
  'failed',
  'partially_refunded',
  'refunded',
]);
export const paymentMethodSchema = z.enum(['card', 'upi', 'netbanking', 'wallet']);

export const searchPaymentsInput = z
  .object({
    merchantId: z.string().optional(),
    status: paymentStatusSchema.optional(),
    method: paymentMethodSchema.optional(),
    orderRef: z.string().optional().describe("The merchant's order number, e.g. ORD-4812"),
    customerEmail: z.email().optional(),
    minAmountMinor: minor.optional(),
    maxAmountMinor: minor.optional(),
    from: z.iso.datetime({ offset: true }).optional().describe('Created at or after (ISO 8601)'),
    to: z.iso.datetime({ offset: true }).optional().describe('Created before (ISO 8601)'),
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.string().optional().describe('nextCursor from the previous page'),
  })
  .refine((v) => !v.minAmountMinor || !v.maxAmountMinor || v.minAmountMinor <= v.maxAmountMinor, {
    message: 'minAmountMinor must not be above maxAmountMinor',
  });
export type SearchPaymentsInput = z.input<typeof searchPaymentsInput>;

export const getPaymentInput = z.object({ paymentId: z.string().min(1) });

export const createRefundInput = z.object({
  paymentId: z.string().min(1),
  amountMinor: minor.optional().describe('Leave out to refund everything still refundable'),
  reason: z.string().trim().min(3).max(500),
  idempotencyKey: z
    .string()
    .min(8)
    .max(100)
    .describe('Any unique string. Retrying with the same key returns the same refund.'),
});
export type CreateRefundInput = z.input<typeof createRefundInput>;

export const settlementReportInput = z.object({ merchantId: z.string().min(1), date: day });
export type SettlementReportInput = z.input<typeof settlementReportInput>;
