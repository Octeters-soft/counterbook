// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import { sql } from 'drizzle-orm';
import { createClient } from 'counterbook/client';
import { accountingClient } from 'counterbook/accounting/client';
import { budgetClient } from 'counterbook/budget/client';
import { inventoryClient } from 'counterbook/inventory/client';
import { itemClient } from 'counterbook/item/client';
import { ledgerClient } from 'counterbook/ledger/client';
import { partyClient } from 'counterbook/party/client';
import { procurementClient } from 'counterbook/procurement/client';
import { hostPlugins } from '../src/plugins.js';

const plugins = hostPlugins();
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({
    plugins,
    http: {
      basePath: '/api',
      resolveCallContext: (req) => {
        const organizationId = req.headers.get('x-org');
        const userId = req.headers.get('x-user') ?? 'buyer';
        return Promise.resolve(
          organizationId ? { actor: { type: 'user', userId }, organizationId } : null,
        );
      },
    },
  });
});
afterAll(async () => {
  await t.close();
});

type Body = Record<string, unknown> & { id?: string; code?: string };
type Line = Record<string, unknown> & { id: string };

function client(organizationId: string) {
  return async (path: string, body: unknown) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId, 'x-user': 'buyer' },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

type Post = ReturnType<typeof client>;

async function ok(post: Post, path: string, body: unknown): Promise<Body> {
  const res = await post(path, body);
  expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body;
}

async function setUp(post: Post) {
  await ok(post, '/accounting/setup', {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
    taxProviderId: 'examplestan-sales-tax',
  });
  await ok(post, '/accounting/fiscal-years', {
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  const chart = await ok(post, '/accounting/accounts/template', {
    templateId: 'examplestan-standard',
  });
  const ids: Record<string, string> = {};
  for (const account of chart.accounts as { code: string; id: string }[]) {
    ids[account.code] = account.id;
  }
  const bag = await ok(post, '/item/units', { code: 'bag', name: 'Bag' });
  const cement = await ok(post, '/item/items', {
    type: 'stock',
    name: 'Cement',
    stockUnitId: bag.id,
  });
  const store = await ok(post, '/inventory/locations', { code: 'W', name: 'Warehouse W' });
  const supplier = await ok(post, '/party/parties', {
    kind: 'organization',
    displayName: 'Harbour Building Supplies',
    roles: [{ role: 'supplier' }],
    // With an Examplestan TIN the 12 % input VAT on its bills is recoverable.
    taxIdentifiers: [{ type: 'examplestan-tin', value: '123456784' }],
  });
  const rival = await ok(post, '/party/parties', {
    kind: 'organization',
    displayName: 'Quay Cement',
    roles: [{ role: 'supplier' }],
  });
  return {
    ids,
    cement: cement.id ?? '',
    store: store.id ?? '',
    supplier: supplier.id ?? '',
    rival: rival.id ?? '',
  };
}

async function gl(post: Post, accountId: string | undefined): Promise<string> {
  const rows = (await ok(post, '/ledger/balances', {
    book: 'gl',
    accountPrefix: `acct:${accountId ?? ''}`,
    asset: 'USD/2',
  })) as unknown as { posted: string }[];
  return rows.reduce((sum, r) => sum + BigInt(r.posted), 0n).toString();
}

/** The end-to-end caller: the typed client, on the same handler and headers. */
function typed(organizationId: string) {
  return createClient({
    baseURL: 'http://localhost/api',
    plugins: [
      accountingClient(),
      budgetClient(),
      inventoryClient(),
      itemClient(),
      ledgerClient(),
      partyClient(),
      procurementClient(),
    ],
    fetch: (url, init) => t.core.handler(new Request(url, init)),
    headers: { 'x-org': organizationId, 'x-user': 'buyer' },
  });
}

type Api = ReturnType<typeof typed>;

async function typedSetUp(api: Api) {
  await api.accounting.setup({
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
    taxProviderId: 'examplestan-sales-tax',
  });
  await api.accounting.createFiscalYear({
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  const chart = await api.accounting.applyCoaTemplate({ templateId: 'examplestan-standard' });
  const byCode = new Map(chart.accounts.map((a) => [a.code, a.id]));
  const id = (code: string): string => {
    const found = byCode.get(code);
    if (!found) throw new Error(`no account ${code}`);
    return found;
  };
  const bag = await api.item.createUnit({ code: 'bag', name: 'Bag' });
  const cement = await api.item.createItem({ type: 'stock', name: 'Cement', stockUnitId: bag.id });
  const store = await api.inventory.createLocation({ code: 'W', name: 'Warehouse W' });
  const supplier = await api.party.create({
    kind: 'organization',
    displayName: 'Harbour Building Supplies',
    roles: [{ role: 'supplier' }],
    // With an Examplestan TIN the 12 % input VAT on its bills is recoverable.
    taxIdentifiers: [{ type: 'examplestan-tin', value: '123456784' }],
  });
  const rival = await api.party.create({
    kind: 'organization',
    displayName: 'Quay Cement',
    roles: [{ role: 'supplier' }],
  });
  return { id, cement: cement.id, store: store.id, supplier: supplier.id, rival: rival.id };
}

/** The GL balance of one account; amounts arrive as strings. */
async function typedGl(api: Api, accountId: string): Promise<string> {
  const rows = await api.ledger.balances({
    book: 'gl',
    accountPrefix: `acct:${accountId}`,
    asset: 'USD/2',
  });
  return rows.reduce((sum, r) => sum + BigInt(r.posted), 0n).toString();
}

async function typedBudgetLine(api: Api, budgetId: string) {
  const line = (await api.budget.budgetReport({ budgetId })).lines?.[0];
  if (!line) throw new Error('missing budget line');
  return line;
}

function one<T>(rows: readonly T[] | undefined): T {
  const row = rows?.[0];
  if (row === undefined) throw new Error('missing line');
  return row;
}

describe('procurement end to end', () => {
  it('runs requisition to cleared cheque, with a budget hold and a price variance', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const api = typed(organizationId);
    const o = await typedSetUp(api);
    await api.procurement.configure({ priceTolerancePct: 10 });
    const plan = await api.budget.createBudget({
      code: 'MAT',
      name: 'Materials',
      from: '2026-01-01',
      to: '2026-12-31',
      policy: { requisition: 'stop', order: 'stop', actual: 'warn' },
      lines: [{ accountId: o.id('5400'), amount: '100000' }],
    });
    await api.budget.submitBudget({ id: plan.id });

    // Requisition, RFQ to two suppliers, quotations, and a comparison that picks the cheaper.
    const req = await api.procurement.createRequisition({
      documentDate: '2026-03-01',
      lines: [
        {
          itemId: o.cement,
          quantity: '100',
          estimatedPrice: '520',
          locationId: o.store,
          taxCategory: 'standard',
        },
      ],
    });
    expect(await api.procurement.submitRequisition({ id: req.id })).toMatchObject({
      status: 'approved',
    });
    const rfq = await api.procurement.createRfq({
      documentDate: '2026-03-01',
      requisitionId: req.id,
      supplierIds: [o.supplier, o.rival],
    });
    await api.procurement.sendRfq({ id: rfq.id });
    const rfqLine = one(rfq.lines);
    const quotes = [];
    for (const [partyId, unitPrice] of [
      [o.supplier, '500'],
      [o.rival, '540'],
    ] as const) {
      const quote = await api.procurement.recordQuotation({
        rfqId: rfq.id,
        partyId,
        validUntil: '2027-06-30',
        lines: [{ rfqLineId: rfqLine.id, quantity: '100', unitPrice, taxCategory: 'standard' }],
      });
      await api.procurement.submitQuotation({ id: quote.id });
      quotes.push(quote);
    }
    const comparison = await api.procurement.createComparison({
      rfqId: rfq.id,
      lines: [
        { rfqLineId: rfqLine.id, quotationLineId: one(quotes[0]?.lines).id, quantity: '100' },
      ],
    });
    const awarded = await api.procurement.submitComparison({ id: comparison.id });
    expect(awarded.status).toBe('approved');
    const orderId = one(awarded.orders).id;

    // The Examplestan line check wants a tax category on every supplier order line.
    await expect(
      api.procurement.createOrder({
        partyId: o.supplier,
        documentDate: '2026-03-01',
        lines: [{ itemId: o.cement, quantity: '1', unitPrice: '500', locationId: o.store }],
      }),
    ).rejects.toMatchObject({ status: 422, code: 'EXAMPLESTAN_TAX_CATEGORY_REQUIRED' });

    // Opening the order holds 100 × 5.00 of the budget.
    const order = await api.procurement.submitOrder({ id: orderId });
    expect(order).toMatchObject({ status: 'open', partyId: o.supplier });
    expect(order.number).toMatch(/^PO-FY26-/);
    expect(await typedBudgetLine(api, plan.id)).toMatchObject({
      committed: '50000',
      available: '50000',
    });

    // Receive 60 bags: Dr stock, Cr goods received not invoiced.
    const draft = await api.procurement.createReceipt({
      orderId,
      locationId: o.store,
      postingDate: '2026-03-05',
      lines: [{ orderLineId: one(order.lines).id, quantityAccepted: '60' }],
    });
    const receipt = await api.procurement.postReceipt({ id: draft.id });
    expect(receipt.status).toBe('posted');
    expect(await typedGl(api, o.id('1600'))).toBe('30000');
    expect(await typedGl(api, o.id('2160'))).toBe('-30000');

    // Issue 20 bags. Stock bought against the budget is not counted again.
    const issue = await api.inventory.createMovement({
      kind: 'issue',
      locationId: o.store,
      postingDate: '2026-03-06',
      lines: [{ itemId: o.cement, quantity: '20' }],
    });
    await api.inventory.postMovement({ movementId: issue.id });
    expect(await typedGl(api, o.id('5400'))).toBe('10000');
    expect((await typedBudgetLine(api, plan.id)).consumed).toBe('0');

    // The bill comes in at 5.50 a bag, inside the 10 % tolerance, so it posts, with 12 % VAT.
    const bill = await api.procurement.createBill({
      partyId: o.supplier,
      documentDate: '2026-03-10',
      lines: [{ receiptLineId: one(receipt.lines).id, quantity: '60', unitPrice: '550' }],
    });
    const posted = await api.accounting.submitDocument({
      documentType: 'accounting.purchaseBill',
      id: bill.billId,
    });
    expect(posted).toMatchObject({ status: 'posted' });
    // Δ = 3,000: 40 bags still on hand revalue stock by 2,000; 20 issued go to variance.
    expect(await typedGl(api, o.id('2160'))).toBe('0');
    expect(await typedGl(api, o.id('2100'))).toBe('-36960');
    expect(await typedGl(api, o.id('1300'))).toBe('3960');
    expect(await typedGl(api, o.id('1600'))).toBe('22000');
    expect(await typedGl(api, o.id('5450'))).toBe('1000');
    expect(await typedBudgetLine(api, plan.id)).toMatchObject({
      consumed: '33000',
      committed: '20000',
      available: '47000',
    });
    const status = await api.procurement.orderStatus({ orderId });
    expect(one(status.lines)).toMatchObject({ ordered: '100', received: '60', billed: '60' });

    // Pay by cheque, then clear it onto the bank.
    const bankParty = await api.party.create({
      kind: 'organization',
      displayName: 'Examplestan National Bank',
      roles: [{ role: 'bank' }],
    });
    await api.accounting.createBankAccount({
      account: { code: '1010' },
      bankPartyId: bankParty.id,
      accountName: 'Operating',
    });
    const payment = await api.accounting.createPayment({
      direction: 'out',
      partyId: o.supplier,
      method: 'cheque',
      account: { code: '1010' },
      amount: '36960',
      postingDate: '2026-03-15',
      currency: 'USD',
      chequeNumber: 'CHQ-0001',
      allocations: [{ documentId: bill.billId, amount: '36960' }],
    });
    const paid = await api.accounting.submitDocument({
      documentType: 'accounting.payment',
      id: payment.id,
    });
    expect(paid).toMatchObject({ status: 'posted' });
    const chequeId = 'chequeId' in paid ? paid.chequeId : undefined;
    if (typeof chequeId !== 'string') throw new Error('the payment has no cheque');
    expect(await typedGl(api, o.id('2100'))).toBe('0');
    expect(await typedGl(api, o.id('2150'))).toBe('-36960');
    const cleared = await api.accounting.transitionCheque({
      chequeId,
      to: 'cleared',
      date: '2026-03-18',
    });
    expect(cleared.status).toBe('cleared');
    expect(await typedGl(api, o.id('2150'))).toBe('0');
    expect(await typedGl(api, o.id('1010'))).toBe('-36960');

    // Closing the order gives back the rest of the hold.
    await api.procurement.closeOrder({ id: orderId });
    expect(await typedBudgetLine(api, plan.id)).toMatchObject({
      committed: '0',
      available: '67000',
    });
    const events = await t.db.execute(
      sql`SELECT type FROM cb_core.event_log
          WHERE organization_id = ${organizationId} AND type LIKE 'procurement.%'`,
    );
    expect(new Set(events.rows.map((r) => (r as { type: string }).type))).toEqual(
      new Set([
        'procurement.requisition.approved',
        'procurement.comparison.approved',
        'procurement.order.opened',
        'procurement.receipt.posted',
        'procurement.bill.matched',
        'procurement.order.closed',
      ]),
    );
  });

  it("buys a booking's supplies against the booking's budget", async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    const o = await setUp(post);
    const contact = await ok(post, '/contacts', { name: 'Harbour Events', email: 'h@example.com' });
    const customer = await ok(post, '/party/parties', {
      kind: 'organization',
      displayName: 'Harbour Events',
      roles: [{ role: 'customer' }],
    });
    const booking = await ok(post, '/events-agency/bookings', {
      contactId: contact.id,
      partyId: customer.id,
      title: 'Summer gala',
    });
    const dimensions = { booking: booking.id };
    const plan = await ok(post, '/budget/budgets', {
      code: 'GALA',
      name: 'Summer gala',
      from: '2026-01-01',
      to: '2026-12-31',
      dimensionKeys: ['booking'],
      policy: { requisition: 'stop', order: 'stop', actual: 'stop' },
      lines: [
        { accountId: o.ids['5400'], amount: '20000', dimensions },
        { accountId: o.ids['5300'], amount: '50000', dimensions },
      ],
    });
    await ok(post, '/budget/budgets/submit', { id: plan.id });

    const order = await ok(post, '/procurement/orders', {
      partyId: o.supplier,
      documentDate: '2026-04-01',
      lines: [
        {
          itemId: o.cement,
          quantity: '10',
          unitPrice: '500',
          locationId: o.store,
          dimensions,
          taxCategory: 'standard',
        },
        {
          description: 'Marquee hire',
          accountId: o.ids['5300'],
          quantity: '1',
          unitPrice: '30000',
          dimensions,
          taxCategory: 'standard',
        },
      ],
    });
    const opened = await ok(post, '/procurement/orders/submit', { id: order.id });
    expect(opened.status).toBe('open');
    const [stockLine, hireLine] = opened.lines as Line[];
    const draft = await ok(post, '/procurement/receipts', {
      orderId: order.id,
      locationId: o.store,
      postingDate: '2026-04-05',
      lines: [
        { orderLineId: stockLine?.id, quantityAccepted: '10' },
        { orderLineId: hireLine?.id, quantityAccepted: '1' },
      ],
    });
    // The hire accrues through procurement's own journal, which the booking guard accepts.
    const receipt = await ok(post, '/procurement/receipts/post', { id: draft.id });
    expect(await gl(post, o.ids['2160'])).toBe('-35000');
    const [stockReceipt, hireReceipt] = receipt.lines as Line[];
    const bill = await ok(post, '/procurement/bills', {
      partyId: o.supplier,
      documentDate: '2026-04-10',
      lines: [
        { receiptLineId: stockReceipt?.id, quantity: '10', unitPrice: '500' },
        { receiptLineId: hireReceipt?.id, quantity: '1', unitPrice: '30000' },
      ],
    });
    const posted = await ok(post, '/accounting/documents/submit', {
      documentType: 'accounting.purchaseBill',
      id: bill.billId,
    });
    expect(posted.status).toBe('posted');
    expect(await gl(post, o.ids['2160'])).toBe('0');
    const report = await ok(post, '/budget/report', { budgetId: plan.id });
    const byAccount = new Map(
      (report.lines as { accountId: string; consumed: string; committed: string }[]).map((l) => [
        l.accountId,
        l,
      ]),
    );
    expect(byAccount.get(o.ids['5400'] ?? '')).toMatchObject({ consumed: '5000', committed: '0' });
    expect(byAccount.get(o.ids['5300'] ?? '')).toMatchObject({ consumed: '30000', committed: '0' });
  });
});
