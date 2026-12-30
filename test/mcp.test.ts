// End-to-end through the MCP protocol: a real SDK client talks to the server the way
// Claude Desktop would, over an in-memory link (fast) and once over real stdio.
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/mcp/server.js';
import { testDatabaseUrl } from './db-url.js';
import { db, makeMerchant, makePayment, makeSettlement, pool, resetDb } from './helpers.js';

let client: Client;

beforeEach(async () => {
  await resetDb();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer({ db, actor: 'test-agent' }).connect(serverSide);
  client = new Client({ name: 'payops-test', version: '1.0.0' });
  await client.connect(clientSide);
});
afterEach(() => client.close());
afterAll(() => pool.end());

type Result = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text?: string }[];
};
const call = async (name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as Result;
const text = (r: Result) => r.content.map((c) => c.text ?? '').join('\n');

describe('MCP server', () => {
  it('advertises 5 tools, marks the refund as destructive, and lists resources and the prompt', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'create_refund',
      'get_payment',
      'get_settlement_report',
      'list_merchants',
      'search_payments',
    ]);
    const refund = tools.find((t) => t.name === 'create_refund')!;
    expect(refund.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    expect(tools.find((t) => t.name === 'search_payments')!.annotations).toMatchObject({
      readOnlyHint: true,
    });

    await makeMerchant({ name: 'Chai Point Express' });
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining([
        'payops://docs/payment-statuses',
        expect.stringMatching(/^payops:\/\/merchants\//),
      ]),
    );
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(['investigate_failed_payment']);
  });

  it('finds a duplicate charge by order number and refunds it exactly once', async () => {
    const m = await makeMerchant();
    const a = await makePayment(m.id, { orderRef: 'ORD-4812', amountMinor: 1_249_900 });
    await makePayment(m.id, { orderRef: 'ORD-4812', amountMinor: 1_249_900 });

    const found = await call('search_payments', { orderRef: 'ORD-4812' });
    const payments = found.structuredContent!.payments as { status: string; amount: string }[];
    expect(payments).toHaveLength(2);
    expect(payments[0]!.amount).toBe('₹12,499.00');

    const args = {
      paymentId: a.id,
      reason: 'Duplicate charge for ORD-4812',
      idempotencyKey: 'agent-ord-4812-1',
    };
    const first = await call('create_refund', args);
    const retry = await call('create_refund', args);
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({
      replayed: false,
      payment: { status: 'refunded' },
    });
    expect(retry.structuredContent).toMatchObject({ replayed: true });
    expect((retry.structuredContent!.refund as { id: string }).id).toBe(
      (first.structuredContent!.refund as { id: string }).id,
    );

    const detail = await call('get_payment', { paymentId: a.id });
    expect(detail.structuredContent).toMatchObject({
      refundableMinor: 0,
      refunds: [{ requestedBy: 'test-agent' }],
    });
  });

  it('returns readable tool errors the agent can act on', async () => {
    const missing = await call('get_payment', { paymentId: 'pay_nope' });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain('NOT_FOUND');

    const tooBig = await call('search_payments', { limit: 500 });
    expect(tooBig.isError).toBe(true);

    const m = await makeMerchant();
    const failed = await makePayment(m.id, { status: 'failed' });
    const refund = await call('create_refund', {
      paymentId: failed.id,
      reason: 'test refund',
      idempotencyKey: 'agent-failed-1',
    });
    expect(refund.isError).toBe(true);
    expect(text(refund)).toContain('REFUND_NOT_ALLOWED');
  });

  it('explains a settlement gap and names the likely missing order', async () => {
    const m = await makeMerchant({ feeBps: 200 });
    await makePayment(m.id, { amountMinor: 100_000, createdAt: new Date('2026-12-10T01:00:00Z') });
    await makePayment(m.id, {
      amountMinor: 61_800,
      createdAt: new Date('2026-12-10T05:00:00Z'),
      orderRef: 'ORD-4377',
    });
    await makeSettlement({
      id: 'stl_x',
      merchantId: m.id,
      settlementDate: '2026-12-10',
      paymentCount: 1,
      grossMinor: 100_000,
      feeMinor: 2_000,
      refundMinor: 0,
      netMinor: 98_000,
    });

    const r = await call('get_settlement_report', { merchantId: m.id, date: '2026-12-10' });
    expect(r.structuredContent).toMatchObject({ status: 'mismatch' });
    expect(r.structuredContent!.summary).toBe(
      'Settlement for 2026-12-10 is off by ₹618.00 gross; likely missing: ORD-4377.',
    );
  });

  it('serves the merchant resource, the status guide and the prompt', async () => {
    const m = await makeMerchant({ name: 'Kalaa Handloom', refundWindowDays: 15, feeBps: 250 });
    const merchant = await client.readResource({ uri: `payops://merchants/${m.id}` });
    const profile = JSON.parse((merchant.contents[0] as { text: string }).text) as Record<
      string,
      string
    >;
    expect(profile).toMatchObject({ name: 'Kalaa Handloom', fee: '2.5% per captured payment' });

    const guide = await client.readResource({ uri: 'payops://docs/payment-statuses' });
    expect((guide.contents[0] as { text: string }).text).toContain('upi_collect_expired');

    const prompt = await client.getPrompt({
      name: 'investigate_failed_payment',
      arguments: { paymentId: 'pay_123' },
    });
    expect(JSON.stringify(prompt.messages)).toContain('Investigate payment pay_123');
  });
});

describe('stdio transport', () => {
  it('starts as a child process and answers tool calls', async () => {
    await makeMerchant({ name: 'GreenBasket Grocery' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/mcp/stdio.ts'],
      env: {
        ...(process.env as Record<string, string>),
        DATABASE_URL: testDatabaseUrl(),
        PAYOPS_ACTOR: 'stdio-test',
      },
      stderr: 'pipe',
    });
    const stdioClient = new Client({ name: 'payops-stdio-test', version: '1.0.0' });
    await stdioClient.connect(transport);
    try {
      const r = (await stdioClient.callTool({ name: 'list_merchants', arguments: {} })) as Result;
      expect(r.structuredContent).toMatchObject({ merchants: [{ name: 'GreenBasket Grocery' }] });
    } finally {
      await stdioClient.close();
    }
  });
});
