import {
  McpServer,
  requireScopes,
  ResourceTemplate,
  type AuthInfo,
} from '@modelcontextprotocol/server';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/create.js';
import { merchants } from '../db/schema.js';
import {
  createRefund,
  createRefundInput,
  DomainError,
  formatInr,
  getPayment,
  getPaymentInput,
  getSettlementReport,
  paymentMethodSchema,
  paymentStatusSchema,
  searchPayments,
  searchPaymentsInput,
  settlementReportInput,
} from '../services/index.js';
import { PAYMENT_STATUS_GUIDE } from './docs.js';

export type ServerDeps = {
  db: Db;
  /**
   * Who is calling, recorded on refunds. Over stdio a fixed name for the local user; over
   * HTTP a function that reads the verified token.
   */
  actor: string | ((authInfo: AuthInfo | undefined) => string);
  version?: string;
};

/** OAuth scopes this server understands. Over stdio there is no token, so no scope check. */
export const SCOPES = { read: 'payments:read', write: 'payments:write' } as const;

// ---------- output shapes the agent sees ----------
// Dates go out as ISO strings, and every amount comes with a formatted copy so the model
// never has to divide paise by 100 itself.
const iso = z.string().describe('ISO 8601 timestamp');
const paymentSummary = z.object({
  id: z.string(),
  merchantId: z.string(),
  orderRef: z.string(),
  amountMinor: z.number(),
  amount: z.string().describe('Formatted, e.g. ₹12,499.00'),
  refundedMinor: z.number(),
  currency: z.string(),
  status: paymentStatusSchema,
  method: paymentMethodSchema,
  failureCode: z.string().nullable(),
  customerEmail: z.string(),
  createdAt: iso,
});
const searchOutput = z.object({
  payments: z.array(paymentSummary),
  nextCursor: z
    .string()
    .nullable()
    .describe('Pass back as cursor to get the next page; null when done'),
});
const refundShape = z.object({
  id: z.string(),
  amountMinor: z.number(),
  amount: z.string(),
  reason: z.string(),
  status: z.string(),
  requestedBy: z.string(),
  createdAt: iso,
});
const paymentDetail = paymentSummary.extend({
  merchantName: z.string(),
  failureMessage: z.string().nullable(),
  capturedAt: iso.nullable(),
  refundableMinor: z.number(),
  refundable: z.string(),
  refundWindowEndsAt: iso.nullable(),
  refunds: z.array(refundShape),
  timeline: z.array(
    z.object({ type: z.string(), at: iso, data: z.record(z.string(), z.unknown()) }),
  ),
});
const refundOutput = z.object({
  refund: refundShape,
  payment: z.object({
    id: z.string(),
    status: z.string(),
    amountMinor: z.number(),
    refundedMinor: z.number(),
  }),
  replayed: z.boolean().describe('true if this key was used before: nothing new was refunded'),
  summary: z.string(),
});
const totals = z.object({
  paymentCount: z.number(),
  grossMinor: z.number(),
  feeMinor: z.number(),
  refundMinor: z.number(),
  netMinor: z.number(),
});
const settlementOutput = z.object({
  merchantId: z.string(),
  merchantName: z.string(),
  date: z.string(),
  status: z.enum(['matched', 'mismatch', 'not_settled_yet', 'nothing_to_settle']),
  expected: totals,
  settled: totals.nullable(),
  differences: z.array(
    z.object({
      field: z.string(),
      expected: z.number(),
      settled: z.number(),
      difference: z.number(),
    }),
  ),
  likelyMissingPayments: z.array(
    z.object({ id: z.string(), orderRef: z.string(), amountMinor: z.number() }),
  ),
  summary: z.string(),
});
const merchantShape = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  feeBps: z.number().describe('Fee in basis points: 200 = 2%'),
  refundWindowDays: z.number(),
});

// ---------- helpers ----------
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

function ok<T extends Record<string, unknown>>(structuredContent: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

/**
 * Runs a tool body. Business errors (DomainError) become tool errors the model can read and
 * recover from. Anything else is a bug: log it to stderr (stdout carries the protocol) and
 * send a generic message, so stack traces and SQL never reach the model.
 */
async function run<T extends Record<string, unknown>>(tool: string, body: () => Promise<T>) {
  try {
    return ok(await body());
  } catch (err) {
    if (err instanceof DomainError) {
      return {
        content: [{ type: 'text' as const, text: `${err.code}: ${err.message}` }],
        isError: true,
      };
    }
    console.error(`[payops-mcp] ${tool} failed`, err);
    return {
      content: [
        {
          type: 'text' as const,
          text: 'INTERNAL: Something went wrong on the server. Try again later.',
        },
      ],
      isError: true,
    };
  }
}

// ---------- the server ----------
export function buildServer({ db, actor, version = '0.4.0' }: ServerDeps): McpServer {
  const actorFor = (authInfo: AuthInfo | undefined) =>
    typeof actor === 'string' ? actor : actor(authInfo);

  const server = new McpServer(
    { name: 'payops-mcp', version },
    {
      instructions:
        'Payments operations for a set of Indian merchants. Amounts are in paise (₹1 = 100). ' +
        'Look things up before acting: use search_payments or get_payment first. ' +
        'Only call create_refund when the user has asked for that refund, and always pass a ' +
        'fresh idempotency key per refund (reuse it only to retry the same refund).',
    },
  );

  server.registerTool(
    'search_payments',
    {
      title: 'Search payments',
      description:
        'Find payments by merchant, status, method, order number, customer email, amount (paise) or ' +
        'creation time. Newest first, up to 50 per page; pass nextCursor back to page. Use orderRef ' +
        'to spot duplicate charges: two captured payments for one order.',
      inputSchema: searchPaymentsInput,
      outputSchema: searchOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      run('search_payments', async () => {
        const { items, nextCursor } = await searchPayments(db, args);
        return {
          payments: items.map((p) => ({
            ...p,
            amount: formatInr(p.amountMinor),
            createdAt: p.createdAt.toISOString(),
          })),
          nextCursor,
        };
      }),
  );

  server.registerTool(
    'get_payment',
    {
      title: 'Get a payment',
      description:
        'One payment in full: merchant, status, failure code and message, refunds so far, how much ' +
        'can still be refunded, when the refund window closes, and the event timeline.',
      inputSchema: getPaymentInput,
      outputSchema: paymentDetail,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      run('get_payment', async () => {
        const p = await getPayment(db, args);
        return {
          id: p.id,
          merchantId: p.merchantId,
          merchantName: p.merchantName,
          orderRef: p.orderRef,
          amountMinor: p.amountMinor,
          amount: formatInr(p.amountMinor),
          refundedMinor: p.refundedMinor,
          currency: p.currency,
          status: p.status,
          method: p.method,
          failureCode: p.failureCode,
          failureMessage: p.failureMessage,
          customerEmail: p.customerEmail,
          createdAt: p.createdAt.toISOString(),
          capturedAt: isoOrNull(p.capturedAt),
          refundableMinor: p.refundableMinor,
          refundable: formatInr(p.refundableMinor),
          refundWindowEndsAt: isoOrNull(p.refundWindowEndsAt),
          refunds: p.refunds.map((r) => ({
            id: r.id,
            amountMinor: r.amountMinor,
            amount: formatInr(r.amountMinor),
            reason: r.reason,
            status: r.status,
            requestedBy: r.requestedBy,
            createdAt: r.createdAt.toISOString(),
          })),
          timeline: p.timeline.map((e) => ({ type: e.type, at: e.at.toISOString(), data: e.data })),
        };
      }),
  );

  server.registerTool(
    'create_refund',
    {
      title: 'Refund a payment',
      description:
        'Refund a captured payment, fully (leave out amountMinor) or partly. Moves money back to the ' +
        'customer, so only call it when the user asked for this refund. Retrying with the same ' +
        'idempotencyKey returns the first refund instead of refunding twice.',
      inputSchema: createRefundInput,
      outputSchema: refundOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      // Over HTTP a token without payments:write gets 403 insufficient_scope before this runs.
      scopeChallenge: requireScopes(SCOPES.write),
    },
    (args, ctx) =>
      run('create_refund', async () => {
        const r = await createRefund(db, args, { requestedBy: actorFor(ctx.http?.authInfo) });
        const amount = formatInr(r.refund.amountMinor);
        return {
          refund: {
            id: r.refund.id,
            amountMinor: r.refund.amountMinor,
            amount,
            reason: r.refund.reason,
            status: r.refund.status,
            requestedBy: r.refund.requestedBy,
            createdAt: r.refund.createdAt.toISOString(),
          },
          payment: r.payment,
          replayed: r.replayed,
          summary: r.replayed
            ? `Already refunded ${amount} with this key (${r.refund.id}); nothing new was refunded.`
            : `Refunded ${amount} on ${r.payment.id}; payment is now ${r.payment.status}.`,
        };
      }),
  );

  server.registerTool(
    'get_settlement_report',
    {
      title: 'Reconcile a settlement',
      description:
        "Compare one merchant-day's captured payments and refunds with what the acquirer settled. " +
        'Days are UTC (YYYY-MM-DD). On a mismatch it lists the differences and, when exactly one ' +
        'payment is missing, the payments whose amount matches the gap.',
      inputSchema: settlementReportInput,
      outputSchema: settlementOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      run('get_settlement_report', async () => {
        const r = await getSettlementReport(db, args);
        const gap = r.differences.find((d) => d.field === 'grossMinor');
        const summary =
          r.status === 'matched'
            ? `Settlement for ${r.date} matches: ${r.expected.paymentCount} payments, net ${formatInr(r.expected.netMinor)}.`
            : r.status === 'mismatch'
              ? `Settlement for ${r.date} is off${gap ? ` by ${formatInr(gap.difference)} gross` : ''}` +
                (r.likelyMissingPayments.length
                  ? `; likely missing: ${r.likelyMissingPayments.map((p) => p.orderRef).join(', ')}.`
                  : '.')
              : r.status === 'not_settled_yet'
                ? `No settlement yet for ${r.date}; ${r.expected.paymentCount} payments are waiting.`
                : `Nothing to settle on ${r.date}.`;
        return { ...r, summary };
      }),
  );

  server.registerTool(
    'list_merchants',
    {
      title: 'List merchants',
      description:
        'All merchants with their ids, fee and refund window. Use it to turn a merchant name into an id.',
      outputSchema: z.object({ merchants: z.array(merchantShape) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      run('list_merchants', async () => ({
        merchants: await db
          .select({
            id: merchants.id,
            name: merchants.name,
            category: merchants.category,
            feeBps: merchants.feeBps,
            refundWindowDays: merchants.refundWindowDays,
          })
          .from(merchants)
          .orderBy(asc(merchants.name)),
      })),
  );

  // ---------- resources ----------
  server.registerResource(
    'merchant',
    new ResourceTemplate('payops://merchants/{merchantId}', {
      list: async () => ({
        resources: (await db.select().from(merchants).orderBy(asc(merchants.name))).map((m) => ({
          uri: `payops://merchants/${m.id}`,
          name: m.name,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: 'Merchant profile',
      description: 'Fees and refund policy for one merchant',
      mimeType: 'application/json',
    },
    async (uri, { merchantId }) => {
      const [m] = await db
        .select()
        .from(merchants)
        .where(eq(merchants.id, String(merchantId)));
      if (!m) throw new Error(`No merchant with id ${String(merchantId)}`);
      const profile = {
        id: m.id,
        name: m.name,
        category: m.category,
        fee: `${m.feeBps / 100}% per captured payment`,
        refundPolicy: `Refunds allowed up to ${m.refundWindowDays} days after capture, fully or in parts.`,
      };
      return {
        contents: [
          { uri: uri.href, mimeType: 'application/json', text: JSON.stringify(profile, null, 2) },
        ],
      };
    },
  );

  server.registerResource(
    'payment-statuses',
    'payops://docs/payment-statuses',
    {
      title: 'Payment statuses and failure codes',
      description: 'What each status and failure code means, and what to tell the customer',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: PAYMENT_STATUS_GUIDE }],
    }),
  );

  // ---------- prompt ----------
  server.registerPrompt(
    'investigate_failed_payment',
    {
      title: 'Investigate a failed payment',
      description: 'Walks through why a payment failed and what to do next',
      argsSchema: z.object({ paymentId: z.string().describe('The payment id, e.g. pay_...') }),
    },
    ({ paymentId }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text:
              `Investigate payment ${paymentId}.\n\n` +
              '1. Call get_payment and read its status, failure code and timeline.\n' +
              '2. Read payops://docs/payment-statuses to explain the failure code in plain words.\n' +
              '3. Call search_payments with the same orderRef to see whether the customer retried, ' +
              'and whether a retry left them charged twice.\n' +
              '4. Tell me what happened, whether the customer was charged, and the next step. ' +
              'Do not refund anything unless I ask.',
          },
        },
      ],
    }),
  );

  return server;
}
