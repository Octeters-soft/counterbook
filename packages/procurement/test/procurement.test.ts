// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accounting, coaTemplatesPoint, dimensionsPoint } from '@counterbook/accounting';
import type { ChartOfAccountsTemplate } from '@counterbook/accounting';
import { budget } from '@counterbook/budget';
import { contribute, definePlugin, uuidv7 } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import { inventory } from '@counterbook/inventory';
import { item } from '@counterbook/item';
import { clockPoint, ledger } from '@counterbook/ledger';
import { party } from '@counterbook/party';
import { createTestCore, testAuthorizer, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { sql } from 'drizzle-orm';
import fc from 'fast-check';
import { lineChecksPoint, procurement, submissionChecksPoint } from '../src/index.js';
import { sharedDimensions } from '../src/support.js';

const PROJECTS = ['p1', 'p2'];
const gate = {
  holdOrders: false,
  holdComparisons: false,
  today: undefined as string | undefined,
};
const subjects: {
  documentType: string;
  documentId: string;
  dimensions: Record<string, string>;
  partyId?: string | undefined;
}[] = [];

const template: ChartOfAccountsTemplate = {
  id: 'procurement-test',
  label: 'Procurement test chart',
  accounts: [
    { key: 'assets', code: '1000', name: 'Assets', type: 'asset', isGroup: true },
    {
      key: 'bank',
      code: '1100',
      name: 'Bank',
      type: 'asset',
      subtype: 'bank',
      parentKey: 'assets',
    },
    {
      key: 'stock',
      code: '1300',
      name: 'Stock',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    {
      key: 'transit',
      code: '1350',
      name: 'In transit',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    { key: 'liabilities', code: '2000', name: 'Liabilities', type: 'liability', isGroup: true },
    {
      key: 'ap',
      code: '2100',
      name: 'Payables',
      type: 'liability',
      subtype: 'payable',
      parentKey: 'liabilities',
    },
    {
      key: 'grni',
      code: '2150',
      name: 'Received not billed',
      type: 'liability',
      subtype: 'goodsReceivedNotInvoiced',
      parentKey: 'liabilities',
    },
    { key: 'equity', code: '3000', name: 'Equity', type: 'equity', isGroup: true },
    {
      key: 'obe',
      code: '3100',
      name: 'Opening balance equity',
      type: 'equity',
      subtype: 'openingBalanceEquity',
      parentKey: 'equity',
    },
    {
      key: 're',
      code: '3200',
      name: 'Retained earnings',
      type: 'equity',
      subtype: 'retainedEarnings',
      parentKey: 'equity',
    },
    { key: 'expenses', code: '5000', name: 'Expenses', type: 'expense', isGroup: true },
    {
      key: 'services',
      code: '5300',
      name: 'Services',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'materials',
      code: '5400',
      name: 'Materials used',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'variance',
      code: '5450',
      name: 'Price variance',
      type: 'expense',
      subtype: 'priceVariance',
      parentKey: 'expenses',
    },
    {
      key: 'adjust',
      code: '5500',
      name: 'Adjustments',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'wastage',
      code: '5600',
      name: 'Wastage',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'rounding',
      code: '5900',
      name: 'Rounding',
      type: 'expense',
      subtype: 'rounding',
      parentKey: 'expenses',
    },
  ],
  mappings: {
    'ap.default': 'ap',
    retainedEarnings: 're',
    openingBalanceEquity: 'obe',
    rounding: 'rounding',
    'inventory.stock': 'stock',
    'inventory.inTransit': 'transit',
    'inventory.consumption': 'materials',
    'inventory.adjustment': 'adjust',
    'inventory.wastage': 'wastage',
    'procurement.goodsReceivedNotInvoiced': 'grni',
    'procurement.priceVariance': 'variance',
  },
};

const plugins = [
  ledger({ autoRollup: false }),
  party(),
  accounting(),
  item(),
  inventory(),
  budget(),
  procurement(),
  definePlugin({
    id: 'procurement-test',
    version: '0.0.0',
    dependsOn: { procurement: '*', accounting: '*' },
    contributes: [
      contribute(coaTemplatesPoint, template),
      contribute(dimensionsPoint, {
        key: 'project',
        label: 'Project',
        validate: (_ctx, values) => Promise.resolve(values.filter((v) => !PROJECTS.includes(v))),
        list: () => Promise.resolve(PROJECTS.map((p) => ({ value: p, label: p }))),
      }),
      contribute(submissionChecksPoint, {
        id: 'procurement-test.orders',
        documentTypes: ['procurement.order'],
        check: () =>
          Promise.resolve(
            gate.holdOrders
              ? { decision: 'hold' as const, reason: 'review' }
              : { decision: 'proceed' as const },
          ),
      }),
      contribute(submissionChecksPoint, {
        id: 'procurement-test.subjects',
        documentTypes: ['procurement.requisition', 'procurement.comparison', 'procurement.order'],
        check: (_ctx, subject) => {
          subjects.push({
            documentType: subject.documentType,
            documentId: subject.documentId,
            dimensions: { ...subject.dimensions },
            partyId: subject.partyId,
          });
          return Promise.resolve({ decision: 'proceed' as const });
        },
      }),
      contribute(submissionChecksPoint, {
        id: 'procurement-test.comparisons',
        documentTypes: ['procurement.comparison'],
        check: () =>
          Promise.resolve(
            gate.holdComparisons
              ? { decision: 'hold' as const, reason: 'review' }
              : { decision: 'proceed' as const },
          ),
      }),
      contribute(clockPoint, {
        id: 'procurement-test.clock',
        today: () => Promise.resolve(gate.today ?? new Date().toISOString().slice(0, 10)),
      }),
      contribute(lineChecksPoint, {
        id: 'procurement-test.noRed',
        check: (_ctx, line) => {
          if (line.dimensions.project === 'p2' && line.taxCategory === 'forbidden') {
            return Promise.reject(new Error('forbidden tax category'));
          }
          return Promise.resolve();
        },
      }),
    ],
  }),
  testAuthorizer(() => true),
] as const;

let t: TestCore<typeof plugins>;
beforeAll(async () => {
  t = await createTestCore({ plugins, poolSize: 10 });
});
afterAll(async () => {
  await t.close();
});

const DATE = '2026-03-01';

interface Org {
  ctx: CallContext;
  acct: Record<string, string>;
  bag: string;
  kg: string;
  cement: string;
  sand: string;
  service: string;
  main: string;
  supplier: string;
  rival: string;
}

async function newOrg(): Promise<Org> {
  const ctx = testCallContext();
  const api = t.core.api;
  await api.accounting.setup(
    {
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
    },
    ctx,
  );
  await api.accounting.createFiscalYear(
    { code: 'FY26', startDate: '2026-01-01', layout: 'monthly' },
    ctx,
  );
  const applied = await api.accounting.applyCoaTemplate({ templateId: 'procurement-test' }, ctx);
  const acct: Record<string, string> = {};
  for (const a of applied.accounts) acct[a.code] = a.id;
  const bag = await api.item.createUnit({ code: 'bag', name: 'Bag' }, ctx);
  const kg = await api.item.createUnit({ code: 'kg', name: 'Kilogram' }, ctx);
  const cement = await api.item.createItem(
    { type: 'stock', name: 'Cement', stockUnitId: bag.id },
    ctx,
  );
  const sand = await api.item.createItem(
    { type: 'stock', name: 'Sand', stockUnitId: kg.id, valuationMethod: 'fifo' },
    ctx,
  );
  const service = await api.item.createItem({ type: 'service', name: 'Cleaning' }, ctx);
  const main = await api.inventory.createLocation({ code: 'W', name: 'Warehouse W' }, ctx);
  const supplier = await api.party.create(
    { kind: 'organization', displayName: 'Supplier', roles: [{ role: 'supplier' }] },
    ctx,
  );
  const rival = await api.party.create(
    { kind: 'organization', displayName: 'Rival', roles: [{ role: 'supplier' }] },
    ctx,
  );
  return {
    ctx,
    acct,
    bag: bag.id,
    kg: kg.id,
    cement: cement.id,
    sand: sand.id,
    service: service.id,
    main: main.id,
    supplier: supplier.id,
    rival: rival.id,
  };
}

async function gl(o: Org, code: string): Promise<bigint> {
  const rows = await t.core.api.ledger.balances(
    { book: 'gl', accountPrefix: `acct:${o.acct[code] ?? ''}`, asset: 'USD/2' },
    o.ctx,
  );
  return rows.reduce((s, r) => s + r.posted, 0n);
}

async function onHand(o: Org, itemId: string) {
  const rows = await t.core.api.inventory.onHand({ itemId, locationId: o.main }, o.ctx);
  return rows[0] ?? { quantity: '0', value: 0n };
}

async function materialsBudget(o: Org, amount = 100_000n, order: 'stop' | 'warn' = 'stop') {
  const api = t.core.api.budget;
  const draft = await api.createBudget(
    {
      code: `B-${uuidv7().slice(-6)}`,
      name: 'Project materials',
      from: '2026-01-01',
      to: '2026-12-31',
      dimensionKeys: ['project'],
      policy: { requisition: 'stop', order, actual: 'warn' },
      lines: [{ accountId: o.acct['5400'] ?? '', amount, dimensions: { project: 'p1' } }],
    },
    o.ctx,
  );
  return api.submitBudget({ id: draft.id }, o.ctx);
}

async function budgetLine(o: Org, budgetId: string) {
  const report = await t.core.api.budget.budgetReport({ budgetId }, o.ctx);
  const line = report.lines?.[0];
  if (!line) throw new Error('missing budget line');
  return line;
}

async function openOrder(
  o: Org,
  lines: {
    itemId?: string;
    description?: string;
    accountId?: string;
    quantity: string;
    unitPrice: bigint;
    unitId?: string;
  }[],
  partyId = o.supplier,
) {
  const api = t.core.api.procurement;
  const draft = await api.createOrder(
    {
      partyId,
      documentDate: DATE,
      lines: lines.map((l) => ({ ...l, locationId: o.main, dimensions: { project: 'p1' } })),
    },
    o.ctx,
  );
  return api.submitOrder({ id: draft.id }, o.ctx);
}

async function receive(
  o: Org,
  orderId: string,
  lines: { orderLineId: string; quantity: string }[],
) {
  const api = t.core.api.procurement;
  const draft = await api.createReceipt(
    {
      orderId,
      locationId: o.main,
      postingDate: '2026-03-05',
      lines: lines.map((l) => ({ orderLineId: l.orderLineId, quantityAccepted: l.quantity })),
    },
    o.ctx,
  );
  return api.postReceipt({ id: draft.id }, o.ctx);
}

async function bill(
  o: Org,
  lines: { receiptLineId?: string; orderLineId?: string; quantity: string; unitPrice: bigint }[],
) {
  const created = await t.core.api.procurement.createBill(
    { partyId: o.supplier, documentDate: '2026-03-10', lines },
    o.ctx,
  );
  const submitted = await t.core.api.accounting.submitDocument(
    { documentType: 'accounting.purchaseBill', id: created.billId },
    o.ctx,
  );
  return { ...created, status: submitted.status };
}

async function eventCount(organizationId: string, type: string): Promise<number> {
  const rows = await t.db.execute(
    sql`SELECT count(*)::int AS n FROM cb_core.event_log
        WHERE organization_id = ${organizationId} AND type = ${type}`,
  );
  return (rows.rows[0] as { n: number } | undefined)?.n ?? 0;
}

function first<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (!row) throw new Error('missing row');
  return row;
}

describe('procurement', () => {
  it('runs the worked example: order hold, partial receipt, issue, bill with variance', async () => {
    const o = await newOrg();
    const api = t.core.api;
    await api.procurement.configure({ priceTolerancePct: 10 }, o.ctx);
    const plan = await materialsBudget(o);
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '100', unitPrice: 500n }]);
    expect(order.status).toBe('open');
    expect(order.number).toMatch(/^PO-FY26-/);
    let line = await budgetLine(o, plan.id);
    expect(line.committed).toBe('50000');
    expect(line.available).toBe('50000');

    const orderLine = first(order.lines);
    const receipt = await receive(o, order.id, [{ orderLineId: orderLine.id, quantity: '60' }]);
    expect(receipt.status).toBe('posted');
    expect(await gl(o, '1300')).toBe(30_000n);
    expect(await gl(o, '2150')).toBe(-30_000n);

    const issue = await api.inventory.createMovement(
      {
        kind: 'issue',
        locationId: o.main,
        postingDate: '2026-03-06',
        dimensions: { project: 'p1' },
        lines: [{ itemId: o.cement, quantity: '20' }],
      },
      o.ctx,
    );
    await api.inventory.postMovement({ movementId: issue.id }, o.ctx);
    expect(await gl(o, '5400')).toBe(10_000n);
    // An issue of stock bought against the budget is not counted again.
    expect((await budgetLine(o, plan.id)).consumed).toBe('0');

    const billed = await bill(o, [
      { receiptLineId: first(receipt.lines).id, quantity: '60', unitPrice: 550n },
    ]);
    expect(billed.status).toBe('posted');
    expect(await gl(o, '2150')).toBe(0n);
    expect(await gl(o, '2100')).toBe(-33_000n);
    expect(await gl(o, '1300')).toBe(22_000n);
    expect(await gl(o, '5450')).toBe(1_000n);
    const stock = await onHand(o, o.cement);
    expect(stock.value).toBe(22_000n);
    line = await budgetLine(o, plan.id);
    expect(line.consumed).toBe('33000');
    expect(line.committed).toBe('20000');
    expect(line.available).toBe('47000');

    const status = await api.procurement.orderStatus({ orderId: order.id }, o.ctx);
    expect(first(status.lines)).toMatchObject({ ordered: '100', received: '60', billed: '60' });
    const prices = await api.item.listPrices({ itemId: o.cement }, o.ctx);
    expect(prices.some((p) => p.supplierPartyId === o.supplier)).toBe(true);
    expect(await eventCount(o.ctx.organizationId ?? '', 'procurement.bill.matched')).toBe(1);

    const closed = await api.procurement.closeOrder({ id: order.id }, o.ctx);
    expect(closed.status).toBe('closed');
    line = await budgetLine(o, plan.id);
    expect(line.committed).toBe('0');
    expect(line.available).toBe('67000');
  });

  it('runs requisition, RFQ, quotations and comparison into a draft order', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const req = await api.createRequisition(
      {
        documentDate: DATE,
        lines: [
          {
            itemId: o.cement,
            quantity: '10',
            estimatedPrice: 500n,
            locationId: o.main,
            dimensions: { project: 'p1' },
          },
        ],
      },
      o.ctx,
    );
    const approved = await api.submitRequisition({ id: req.id }, o.ctx);
    expect(approved.status).toBe('approved');
    const rfq = await api.createRfq(
      { documentDate: DATE, requisitionId: req.id, supplierIds: [o.supplier, o.rival] },
      o.ctx,
    );
    await api.sendRfq({ id: rfq.id }, o.ctx);
    const rfqLine = first(rfq.lines);
    const cheap = await api.recordQuotation(
      {
        rfqId: rfq.id,
        partyId: o.rival,
        validUntil: '2026-12-31',
        lines: [{ rfqLineId: rfqLine.id, quantity: '10', unitPrice: 450n }],
      },
      o.ctx,
    );
    const dear = await api.recordQuotation(
      {
        rfqId: rfq.id,
        partyId: o.supplier,
        validUntil: '2026-12-31',
        lines: [{ rfqLineId: rfqLine.id, quantity: '10', unitPrice: 480n }],
      },
      o.ctx,
    );
    await api.submitQuotation({ id: cheap.id }, o.ctx);
    await api.submitQuotation({ id: dear.id }, o.ctx);
    const offers = first(await api.compareQuotations({ rfqId: rfq.id }, o.ctx)).offers;
    expect(offers.map((x) => [x.partyId, x.amount, x.lowest])).toEqual([
      [o.rival, 4_500n, true],
      [o.supplier, 4_800n, false],
    ]);
    const unjustified = await api.createComparison(
      {
        rfqId: rfq.id,
        lines: [{ rfqLineId: rfqLine.id, quotationLineId: first(dear.lines).id, quantity: '10' }],
      },
      o.ctx,
    );
    await expect(api.submitComparison({ id: unjustified.id }, o.ctx)).rejects.toMatchObject({
      code: 'PROCUREMENT_JUSTIFICATION_REQUIRED',
    });
    const justified = await api.createComparison(
      {
        rfqId: rfq.id,
        lines: [
          {
            rfqLineId: rfqLine.id,
            quotationLineId: first(dear.lines).id,
            quantity: '10',
            justification: 'Faster delivery',
          },
        ],
      },
      o.ctx,
    );
    const awarded = await api.submitComparison({ id: justified.id }, o.ctx);
    expect(awarded.status).toBe('approved');
    expect(await api.getComparison({ id: justified.id }, o.ctx)).toMatchObject({
      status: 'approved',
      lines: [{ justification: 'Faster delivery' }],
      orders: awarded.orders,
    });
    expect(awarded.orders).toHaveLength(1);
    const order = await api.getOrder({ id: first(awarded.orders).id }, o.ctx);
    expect(order).toMatchObject({
      status: 'draft',
      partyId: o.supplier,
      comparisonId: justified.id,
    });
    expect(first(order.lines)).toMatchObject({
      quantity: '10',
      unitPrice: 480n,
      requisitionLineId: first(req.lines).id,
    });
  });

  it('stops an order over budget, and holds an order for approval', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    await materialsBudget(o, 10_000n);
    const draft = await api.createOrder(
      {
        partyId: o.supplier,
        documentDate: DATE,
        lines: [
          {
            itemId: o.cement,
            quantity: '30',
            unitPrice: 500n,
            locationId: o.main,
            dimensions: { project: 'p1' },
          },
        ],
      },
      o.ctx,
    );
    await expect(api.submitOrder({ id: draft.id }, o.ctx)).rejects.toMatchObject({
      code: 'BUDGET_EXCEEDED',
    });
    gate.holdOrders = true;
    try {
      const small = await api.createOrder(
        {
          partyId: o.supplier,
          documentDate: DATE,
          lines: [{ itemId: o.cement, quantity: '10', unitPrice: 500n, locationId: o.main }],
        },
        o.ctx,
      );
      const held = await api.submitOrder({ id: small.id }, o.ctx);
      expect(held).toMatchObject({ status: 'submitted', holdReason: 'review' });
      const opened = await api.resumeOrder({ id: small.id, decision: 'approved' }, o.ctx);
      expect(opened.status).toBe('open');
    } finally {
      gate.holdOrders = false;
    }
  });

  it('refuses over-receipt and over-billing, and holds a bill outside price tolerance', async () => {
    const o = await newOrg();
    const api = t.core.api;
    await api.procurement.configure({ receiptTolerancePct: 10, priceTolerancePct: 5 }, o.ctx);
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '10', unitPrice: 500n }]);
    const orderLine = first(order.lines);
    await expect(
      receive(o, order.id, [{ orderLineId: orderLine.id, quantity: '12' }]),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_OVER_RECEIPT' });
    const receipt = await receive(o, order.id, [{ orderLineId: orderLine.id, quantity: '11' }]);
    const receiptLine = first(receipt.lines);
    const tooMany = await api.procurement.createBill(
      {
        partyId: o.supplier,
        documentDate: '2026-03-10',
        lines: [{ receiptLineId: receiptLine.id, quantity: '13', unitPrice: 500n }],
      },
      o.ctx,
    );
    await expect(
      api.accounting.submitDocument(
        { documentType: 'accounting.purchaseBill', id: tooMany.billId },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_OVERBILLED' });
    await api.accounting.cancelDocument(
      { documentType: 'accounting.purchaseBill', id: tooMany.billId },
      o.ctx,
    );
    const dear = await bill(o, [
      { receiptLineId: receiptLine.id, quantity: '11', unitPrice: 600n },
    ]);
    expect(dear.status).toBe('submitted');
    const doc = await api.accounting.getDocument(
      { documentType: 'accounting.purchaseBill', id: dear.billId },
      o.ctx,
    );
    expect(doc.holdReason).toBe('price_variance');
    const resumed = await api.accounting.resumeSubmission(
      { documentType: 'accounting.purchaseBill', id: dear.billId, outcome: 'approved' },
      o.ctx,
    );
    expect(resumed.status).toBe('posted');
    expect(await gl(o, '2150')).toBe(0n);
    // Everything is still on hand, so the whole variance goes to stock.
    expect(await gl(o, '1300')).toBe(6_600n);
    expect(await gl(o, '5450')).toBe(0n);
  });

  it('accrues and bills a non-stock line, and clears its variance', async () => {
    const o = await newOrg();
    const order = await openOrder(o, [
      {
        itemId: o.service,
        accountId: o.acct['5300'] ?? '',
        quantity: '1',
        unitPrice: 20_000n,
      },
    ]);
    const receipt = await receive(o, order.id, [
      { orderLineId: first(order.lines).id, quantity: '1' },
    ]);
    expect(await gl(o, '5300')).toBe(20_000n);
    expect(await gl(o, '2150')).toBe(-20_000n);
    const billed = await bill(o, [
      { receiptLineId: first(receipt.lines).id, quantity: '1', unitPrice: 20_000n },
    ]);
    expect(billed.status).toBe('posted');
    expect(await gl(o, '2150')).toBe(0n);
    expect(await gl(o, '2100')).toBe(-20_000n);
  });

  it('returns billed stock to the supplier with a debit note', async () => {
    const o = await newOrg();
    const api = t.core.api;
    await api.procurement.configure({ priceTolerancePct: 20 }, o.ctx);
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '10', unitPrice: 500n }]);
    const receipt = await receive(o, order.id, [
      { orderLineId: first(order.lines).id, quantity: '10' },
    ]);
    await bill(o, [{ receiptLineId: first(receipt.lines).id, quantity: '10', unitPrice: 550n }]);
    expect(await gl(o, '1300')).toBe(5_500n);
    const draft = await api.procurement.createSupplierReturn(
      {
        receiptId: receipt.id,
        postingDate: '2026-03-12',
        lines: [{ receiptLineId: first(receipt.lines).id, quantity: '4' }],
      },
      o.ctx,
    );
    const posted = await api.procurement.postSupplierReturn({ id: draft.id }, o.ctx);
    expect(posted.status).toBe('posted');
    expect(posted.debitNoteId).not.toBeNull();
    expect((await onHand(o, o.cement)).value).toBe(3_300n);
    expect(await gl(o, '1300')).toBe(3_300n);
    expect(await gl(o, '2150')).toBe(0n);
    expect(await gl(o, '2100')).toBe(-3_300n);
    const status = await api.procurement.orderStatus({ orderId: order.id }, o.ctx);
    expect(first(status.lines).returned).toBe('4');
  });

  // Order 10, receive 6, bill part of it, then return all 6. `owed` is payables after each return.
  const cases = [
    {
      name: 'one bill',
      price: 500n,
      bills: [['4', 500n]],
      returns: ['3', '3'],
      owed: [-500n, 0n],
    },
    {
      name: 'bills at two prices',
      price: 500n,
      bills: [
        ['2', 600n],
        ['2', 500n],
      ],
      returns: ['1', '2', '3'],
      owed: [-1_600n, -500n, 0n],
    },
    {
      name: 'part units that round',
      price: 7n,
      bills: [['1', 7n]],
      returns: ['0.5', '0.5', '5'],
      owed: [-3n, 0n, 0n],
    },
  ] as const;

  it.each(cases.flatMap((c) => [true, false].map((stocked) => ({ ...c, stocked }))))(
    'gives back no more than was billed across returns: $name, stocked $stocked',
    async ({ price, bills, returns, owed, stocked }) => {
      const o = await newOrg();
      const api = t.core.api;
      await api.procurement.configure({ priceTolerancePct: 20 }, o.ctx);
      const plan = await materialsBudget(o);
      const item = stocked
        ? { itemId: o.cement }
        : { itemId: o.service, accountId: o.acct['5400'] ?? '' };
      const order = await openOrder(o, [{ ...item, quantity: '10', unitPrice: price }]);
      const receipt = await receive(o, order.id, [
        { orderLineId: first(order.lines).id, quantity: '6' },
      ]);
      const receiptLineId = first(receipt.lines).id;
      for (const [quantity, unitPrice] of bills) {
        await bill(o, [{ receiptLineId, quantity, unitPrice }]);
      }
      for (const [i, quantity] of returns.entries()) {
        const draft = await api.procurement.createSupplierReturn(
          {
            receiptId: receipt.id,
            postingDate: '2026-03-12',
            lines: [{ receiptLineId, quantity }],
          },
          o.ctx,
        );
        await api.procurement.postSupplierReturn({ id: draft.id }, o.ctx);
        expect(await gl(o, '2100')).toBe(owed[i]);
      }
      // Goods received not invoiced, stock, expense and variance all clear.
      for (const code of ['2150', '1300', '5400', '5450']) expect(await gl(o, code)).toBe(0n);
      expect((await budgetLine(o, plan.id)).consumed).toBe('0');
    },
  );

  it('records a direct purchase with payment', async () => {
    const o = await newOrg();
    const api = t.core.api;
    const id = uuidv7();
    const input = {
      id,
      partyId: o.supplier,
      locationId: o.main,
      postingDate: DATE,
      lines: [{ itemId: o.cement, quantity: '5', unitPrice: 500n }],
      payment: { method: 'transfer' as const, account: { code: '1100' } },
    };
    const done = await api.procurement.directPurchase(input, o.ctx);
    expect(done.paymentId).not.toBeNull();
    expect(await gl(o, '1300')).toBe(2_500n);
    expect(await gl(o, '2150')).toBe(0n);
    expect(await gl(o, '2100')).toBe(0n);
    expect(await gl(o, '1100')).toBe(-2_500n);
    const again = await api.procurement.directPurchase(input, o.ctx);
    expect(again).toEqual(done);
    expect(await gl(o, '1300')).toBe(2_500n);
  });

  it('replays creates by id, refuses changed content, and protects suppliers with open orders', async () => {
    const o = await newOrg();
    const api = t.core.api;
    const id = uuidv7();
    const input = {
      id,
      partyId: o.supplier,
      documentDate: DATE,
      lines: [{ itemId: o.cement, quantity: '2', unitPrice: 500n, locationId: o.main }],
    };
    const a = await api.procurement.createOrder(input, o.ctx);
    const b = await api.procurement.createOrder(input, o.ctx);
    expect(b.id).toBe(a.id);
    await expect(
      api.procurement.createOrder({ ...input, documentDate: '2026-03-02' }, o.ctx),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await api.procurement.submitOrder({ id }, o.ctx);
    await expect(api.party.delete({ partyId: o.supplier }, o.ctx)).rejects.toBeTruthy();
  });

  it('sends an amended order through the checks again', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const api = t.core.api.procurement;
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '1', unitPrice: 500n }]);
    const amended = await api.amendOrder({ id: order.id, lines: cementLines(o, '100') }, o.ctx);
    expect(amended).toMatchObject({ status: 'draft', revision: 2, number: order.number });
    expect((await budgetLine(o, plan.id)).committed).toBe('0');

    gate.holdOrders = true;
    const sent = await api.submitOrder({ id: order.id }, o.ctx);
    gate.holdOrders = false;
    expect(sent.status).toBe('submitted');
    const approved = await api.resumeOrder({ id: order.id, decision: 'approved' }, o.ctx);
    expect(approved).toMatchObject({ status: 'open', revision: 2, number: order.number });
    expect((await budgetLine(o, plan.id)).committed).toBe('50000');
    await api.cancelOrder({ id: order.id }, o.ctx);
    expect((await budgetLine(o, plan.id)).committed).toBe('0');
  });

  it('takes a FIFO receipt into a layer and revalues it on the bill', async () => {
    const o = await newOrg();
    const api = t.core.api;
    await api.procurement.configure({ priceTolerancePct: 50 }, o.ctx);
    const order = await openOrder(o, [{ itemId: o.sand, quantity: '100', unitPrice: 10n }]);
    const receipt = await receive(o, order.id, [
      { orderLineId: first(order.lines).id, quantity: '100' },
    ]);
    await bill(o, [{ receiptLineId: first(receipt.lines).id, quantity: '100', unitPrice: 12n }]);
    expect((await onHand(o, o.sand)).value).toBe(1_200n);
    expect(await gl(o, '1300')).toBe(1_200n);
    expect(await gl(o, '2150')).toBe(0n);
  });

  it("keeps one tenant out of another tenant's orders and receipts", async () => {
    const o = await newOrg();
    const other = await newOrg();
    const api = t.core.api.procurement;
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '5', unitPrice: 500n }]);
    const receipt = await receive(o, order.id, [
      { orderLineId: first(order.lines).id, quantity: '5' },
    ]);
    await expect(api.getOrder({ id: order.id }, other.ctx)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(api.getReceipt({ id: receipt.id }, other.ctx)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      api.createReceipt(
        {
          orderId: order.id,
          locationId: other.main,
          postingDate: '2026-03-05',
          lines: [{ orderLineId: first(order.lines).id, quantityAccepted: '1' }],
        },
        other.ctx,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await api.listOrders({}, other.ctx)).toEqual({ items: [], next: null });
    expect(await api.openReceipts({}, other.ctx)).toEqual([]);
    // A bill naming another tenant's receipt or order line is refused without saying anything
    // about it.
    for (const line of [
      { receiptLineId: first(receipt.lines).id },
      { orderLineId: first(order.lines).id },
    ]) {
      const refused = await api
        .createBill(
          {
            partyId: other.supplier,
            documentDate: '2026-03-10',
            lines: [{ ...line, quantity: '1', unitPrice: 500n }],
          },
          other.ctx,
        )
        .then(
          () => null,
          (err: unknown) => err as { code: string; params: unknown },
        );
      expect(refused?.code).toBe('PROCUREMENT_INVALID');
      const said = JSON.stringify(refused?.params);
      for (const id of [order.id, receipt.id, first(receipt.lines).id, first(order.lines).id]) {
        expect(said).not.toContain(id);
      }
    }
  });

  it("refuses a comparison that chooses another tenant's quotation line", async () => {
    const api = t.core.api.procurement;
    // An RFQ for one cement line with one submitted quotation, in organization `o`.
    const quoted = async (o: Awaited<ReturnType<typeof newOrg>>, unitPrice: bigint) => {
      const req = await api.createRequisition(
        {
          documentDate: DATE,
          lines: [{ itemId: o.cement, quantity: '10', estimatedPrice: 500n, locationId: o.main }],
        },
        o.ctx,
      );
      await api.submitRequisition({ id: req.id }, o.ctx);
      const rfq = await api.createRfq(
        { documentDate: DATE, requisitionId: req.id, supplierIds: [o.supplier] },
        o.ctx,
      );
      await api.sendRfq({ id: rfq.id }, o.ctx);
      const rfqLine = first(rfq.lines);
      const quote = await api.recordQuotation(
        {
          rfqId: rfq.id,
          partyId: o.supplier,
          validUntil: '2026-12-31',
          lines: [{ rfqLineId: rfqLine.id, quantity: '10', unitPrice }],
        },
        o.ctx,
      );
      await api.submitQuotation({ id: quote.id }, o.ctx);
      return { rfq, rfqLine, quoteLine: first(quote.lines) };
    };
    const o = await newOrg();
    const other = await newOrg();
    const theirs = await quoted(o, 450n);
    const mine = await quoted(other, 480n);
    // A comparison must not store another tenant's quotation line, or it would be priced with
    // that tenant's quote.
    await expect(
      api.createComparison(
        {
          rfqId: mine.rfq.id,
          lines: [
            { rfqLineId: mine.rfqLine.id, quotationLineId: theirs.quoteLine.id, quantity: '10' },
          ],
        },
        other.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_INVALID', params: { reason: 'quotation_line' } });
    const own = await api.createComparison(
      {
        rfqId: mine.rfq.id,
        lines: [{ rfqLineId: mine.rfqLine.id, quotationLineId: mine.quoteLine.id, quantity: '10' }],
      },
      other.ctx,
    );
    expect((await api.submitComparison({ id: own.id }, other.ctx)).status).toBe('approved');
  });

  it('clears goods received not invoiced after any bill and return (property)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .record({
            ordered: fc.integer({ min: 2, max: 30 }),
            price: fc.integer({ min: 1, max: 999 }),
            billed: fc.integer({ min: 1, max: 1_999 }),
            receivedPct: fc.integer({ min: 1, max: 100 }),
            issuedPct: fc.integer({ min: 0, max: 100 }),
            returnedPct: fc.integer({ min: 0, max: 100 }),
          })
          .map((r) => {
            const received = Math.max(1, Math.floor((r.ordered * r.receivedPct) / 100));
            const issued = Math.floor((received * r.issuedPct) / 100);
            const returned = Math.floor(((received - issued) * r.returnedPct) / 100);
            return { ...r, received, issued, returned };
          }),
        async (c) => {
          const o = await newOrg();
          const api = t.core.api;
          await api.procurement.configure({ priceToleranceAmount: 1_000_000n }, o.ctx);
          const order = await openOrder(o, [
            { itemId: o.cement, quantity: String(c.ordered), unitPrice: BigInt(c.price) },
          ]);
          const receipt = await receive(o, order.id, [
            { orderLineId: first(order.lines).id, quantity: String(c.received) },
          ]);
          if (c.issued > 0) {
            const issue = await api.inventory.createMovement(
              {
                kind: 'issue',
                locationId: o.main,
                postingDate: '2026-03-06',
                lines: [{ itemId: o.cement, quantity: String(c.issued) }],
              },
              o.ctx,
            );
            await api.inventory.postMovement({ movementId: issue.id }, o.ctx);
          }
          const receiptLine = first(receipt.lines);
          const billed = await bill(o, [
            {
              receiptLineId: receiptLine.id,
              quantity: String(c.received),
              unitPrice: BigInt(c.billed),
            },
          ]);
          expect(billed.status).toBe('posted');
          if (c.returned > 0) {
            const draft = await api.procurement.createSupplierReturn(
              {
                receiptId: receipt.id,
                postingDate: '2026-03-12',
                lines: [{ receiptLineId: receiptLine.id, quantity: String(c.returned) }],
              },
              o.ctx,
            );
            await api.procurement.postSupplierReturn({ id: draft.id }, o.ctx);
          }
          expect(await gl(o, '2150')).toBe(0n);
          const rec = await api.inventory.stockReconciliation({}, o.ctx);
          expect(rec.difference).toBe(0n);
          const owed = BigInt((c.received - c.returned) * c.billed);
          expect(await gl(o, '2100')).toBe(-owed);
        },
      ),
      { numRuns: 8 },
    );
  });
});

const subjectOf = (id: string) => subjects.find((s) => s.documentId === id);

/** A requisition line of `quantity` cement for `project`. */
function reqLine(o: Org, quantity: string, project: string | undefined = 'p1') {
  return {
    itemId: o.cement,
    quantity,
    estimatedPrice: 500n,
    locationId: o.main,
    dimensions: project ? { project } : {},
  };
}

describe('procurement for host apps', () => {
  describe('shared dimensions', () => {
    it('keeps what every line holds and drops the rest', () => {
      expect(sharedDimensions([])).toEqual({});
      expect(
        sharedDimensions([{ dimensions: { project: 'p1' } }, { dimensions: { project: 'p1' } }]),
      ).toEqual({ project: 'p1' });
      expect(
        sharedDimensions([
          { dimensions: { project: 'p1', site: 'a' } },
          { dimensions: { project: 'p1', site: 'b' } },
        ]),
      ).toEqual({ project: 'p1' });
      expect(
        sharedDimensions([{ dimensions: { project: 'p1' } }, { dimensions: { project: 'p2' } }]),
      ).toEqual({});
      expect(sharedDimensions([{ dimensions: { project: 'p1' } }, { dimensions: {} }])).toEqual({});
    });
  });

  describe('row version', () => {
    it('starts at 1 and moves by one on every change', async () => {
      const o = await newOrg();
      const api = t.core.api.procurement;
      const req = await api.createRequisition(
        { documentDate: DATE, lines: [reqLine(o, '5')] },
        o.ctx,
      );
      expect(req.rowVersion).toBe(1);
      const edited = await api.updateRequisition(
        { id: req.id, rowVersion: 1, documentDate: DATE, lines: [reqLine(o, '6')] },
        o.ctx,
      );
      expect(edited.rowVersion).toBe(2);
      const approved = await api.submitRequisition({ id: req.id }, o.ctx);
      expect(approved.rowVersion).toBeGreaterThan(2);
      expect((await api.getRequisition({ id: req.id }, o.ctx)).rowVersion).toBe(
        approved.rowVersion,
      );

      const rfq = await api.createRfq(
        { documentDate: DATE, requisitionId: req.id, supplierIds: [o.supplier] },
        o.ctx,
      );
      expect(rfq.rowVersion).toBe(1);
      expect((await api.sendRfq({ id: rfq.id }, o.ctx)).rowVersion).toBe(2);

      const order = await api.createOrder(
        {
          partyId: o.supplier,
          documentDate: DATE,
          lines: [{ itemId: o.cement, quantity: '1', unitPrice: 10n, locationId: o.main }],
        },
        o.ctx,
      );
      expect(order.rowVersion).toBe(1);
      const open = await api.submitOrder({ id: order.id }, o.ctx);
      expect(open.rowVersion).toBeGreaterThan(1);
      const draft = await api.createReceipt(
        {
          orderId: open.id,
          locationId: o.main,
          postingDate: '2026-03-05',
          lines: [{ orderLineId: first(open.lines).id, quantityAccepted: '1' }],
        },
        o.ctx,
      );
      expect(draft.rowVersion).toBe(1);
      expect((await api.postReceipt({ id: draft.id }, o.ctx)).rowVersion).toBeGreaterThan(1);
    });
  });

  describe('approval subjects', () => {
    it('carries shared dimensions, and the party only when it is one', async () => {
      const o = await newOrg();
      const api = t.core.api.procurement;
      const one = await api.createRequisition(
        { documentDate: DATE, lines: [reqLine(o, '1', 'p1'), reqLine(o, '2', 'p1')] },
        o.ctx,
      );
      await api.submitRequisition({ id: one.id }, o.ctx);
      expect(subjectOf(one.id)).toMatchObject({ dimensions: { project: 'p1' } });

      const mixed = await api.createRequisition(
        { documentDate: DATE, lines: [reqLine(o, '1', 'p1'), reqLine(o, '2', 'p2')] },
        o.ctx,
      );
      await api.submitRequisition({ id: mixed.id }, o.ctx);
      expect(subjectOf(mixed.id)?.dimensions).toEqual({});

      const order = await api.createOrder(
        {
          partyId: o.supplier,
          documentDate: DATE,
          lines: [
            {
              itemId: o.cement,
              quantity: '1',
              unitPrice: 10n,
              locationId: o.main,
              dimensions: { project: 'p2' },
            },
          ],
        },
        o.ctx,
      );
      await api.submitOrder({ id: order.id }, o.ctx);
      expect(subjectOf(order.id)).toMatchObject({
        dimensions: { project: 'p2' },
        partyId: o.supplier,
      });
    });

    it('gives a comparison one party for one supplier and none for two', async () => {
      const o = await newOrg();
      const api = t.core.api.procurement;
      // One RFQ line per supplier; each supplier wins the line with its own index.
      const award = async (suppliers: string[]) => {
        const rfq = await api.createRfq(
          {
            documentDate: DATE,
            supplierIds: suppliers,
            lines: suppliers.map(() => ({
              itemId: o.cement,
              quantity: '4',
              locationId: o.main,
              dimensions: { project: 'p1' },
            })),
          },
          o.ctx,
        );
        await api.sendRfq({ id: rfq.id }, o.ctx);
        const lines: { rfqLineId: string; quotationLineId: string; quantity: string }[] = [];
        for (const [index, partyId] of suppliers.entries()) {
          const quote = await api.recordQuotation(
            {
              rfqId: rfq.id,
              partyId,
              validUntil: '2099-12-31',
              lines: rfq.lines.map((l) => ({ rfqLineId: l.id, quantity: '4', unitPrice: 100n })),
            },
            o.ctx,
          );
          await api.submitQuotation({ id: quote.id }, o.ctx);
          lines.push({
            rfqLineId: rfq.lines[index]?.id ?? '',
            quotationLineId: quote.lines[index]?.id ?? '',
            quantity: '4',
          });
        }
        const comparison = await api.createComparison({ rfqId: rfq.id, lines }, o.ctx);
        await api.submitComparison({ id: comparison.id }, o.ctx);
        return comparison.id;
      };
      const single = await award([o.supplier]);
      expect(subjectOf(single)).toMatchObject({
        dimensions: { project: 'p1' },
        partyId: o.supplier,
      });
      const double = await award([o.supplier, o.rival]);
      expect(subjectOf(double)?.partyId).toBeUndefined();
      expect(subjectOf(double)?.dimensions).toEqual({ project: 'p1' });
    });
  });

  describe('lists', () => {
    it('pages newest first over equal times and caller ids, with no gap and no repeat', async () => {
      const o = await newOrg();
      const api = t.core.api.procurement;
      // Caller ids that do not sort by time, created in one transaction-time burst.
      const ids = Array.from({ length: 7 }, () => uuidv7());
      for (const id of [...ids].reverse()) {
        await api.createRequisition({ id, documentDate: DATE, lines: [reqLine(o, '1')] }, o.ctx);
      }
      await t.db.execute(
        sql`UPDATE cb_procurement.purchase_requisition SET created_at = now() WHERE organization_id = ${o.ctx.organizationId ?? ''}`,
      );
      const seen: string[] = [];
      let before: string | undefined;
      for (let pageNo = 0; pageNo < 10; pageNo += 1) {
        const page = await api.listRequisitions({ limit: 3, ...(before ? { before } : {}) }, o.ctx);
        seen.push(...page.items.map((r) => r.id));
        if (!page.next) break;
        before = page.next;
      }
      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
      expect([...seen].sort()).toEqual([...ids].sort());
      // Within the equal times the order is by id, newest first.
      expect(seen).toEqual([...seen].sort().reverse());
    });

    it('refuses a cursor that is not a document of the organization', async () => {
      const o = await newOrg();
      const other = await newOrg();
      const api = t.core.api.procurement;
      const mine = await api.createRequisition(
        { documentDate: DATE, lines: [reqLine(o, '1')] },
        o.ctx,
      );
      await expect(api.listRequisitions({ before: uuidv7() }, o.ctx)).rejects.toMatchObject({
        code: 'PROCUREMENT_INVALID',
      });
      await expect(api.listRequisitions({ before: mine.id }, other.ctx)).rejects.toMatchObject({
        code: 'PROCUREMENT_INVALID',
      });
      expect(await api.listRequisitions({}, other.ctx)).toEqual({ items: [], next: null });
    });

    it('filters requisitions, RFQs and orders by status, party and dimensions', async () => {
      const o = await newOrg();
      const api = t.core.api.procurement;
      const p1 = await api.createRequisition(
        { documentDate: DATE, lines: [reqLine(o, '1', 'p1')] },
        o.ctx,
      );
      const p2 = await api.createRequisition(
        { documentDate: DATE, lines: [reqLine(o, '1', 'p2')] },
        o.ctx,
      );
      const both = await api.createRequisition(
        { documentDate: DATE, lines: [reqLine(o, '1', 'p1'), reqLine(o, '1', 'p2')] },
        o.ctx,
      );
      await api.submitRequisition({ id: p2.id }, o.ctx);
      const ids = async (input: Parameters<typeof api.listRequisitions>[0]) =>
        (await api.listRequisitions(input, o.ctx)).items.map((r) => r.id).sort();
      expect(await ids({ dimensions: { project: 'p1' } })).toEqual([p1.id, both.id].sort());
      expect(await ids({ dimensions: { project: 'p2' } })).toEqual([p2.id, both.id].sort());
      expect(await ids({ dimensions: { project: 'p3' } })).toEqual([]);
      expect(await ids({ status: 'approved' })).toEqual([p2.id]);
      expect(await ids({ status: 'draft', dimensions: { project: 'p2' } })).toEqual([both.id]);

      const rfq = await api.createRfq(
        { documentDate: DATE, requisitionId: p2.id, supplierIds: [o.supplier] },
        o.ctx,
      );
      await api.createRfq(
        {
          documentDate: DATE,
          supplierIds: [o.rival],
          lines: [{ itemId: o.cement, quantity: '1', dimensions: { project: 'p1' } }],
        },
        o.ctx,
      );
      const rfqIds = async (input: Parameters<typeof api.listRfqs>[0]) =>
        (await api.listRfqs(input, o.ctx)).items.map((r) => r.id);
      expect(await rfqIds({ requisitionId: p2.id })).toEqual([rfq.id]);
      expect(await rfqIds({ partyId: o.supplier })).toEqual([rfq.id]);
      expect(await rfqIds({ dimensions: { project: 'p2' } })).toEqual([rfq.id]);
      expect(await rfqIds({ status: 'sent' })).toEqual([]);
      expect(await rfqIds({})).toHaveLength(2);

      await openOrder(o, [{ itemId: o.cement, quantity: '1', unitPrice: 10n }]);
      await openOrder(o, [{ itemId: o.cement, quantity: '1', unitPrice: 10n }], o.rival);
      const orders = await api.listOrders({ partyId: o.rival, status: 'open' }, o.ctx);
      expect(orders.items).toHaveLength(1);
      expect((await api.listOrders({ dimensions: { project: 'p1' } }, o.ctx)).items).toHaveLength(
        2,
      );
      expect((await api.listOrders({ dimensions: { project: 'p2' } }, o.ctx)).items).toEqual([]);
    });

    it('lists quotations, comparisons, receipts and returns by their filters', async () => {
      const o = await newOrg();
      const api = t.core.api.procurement;
      const rfq = await api.createRfq(
        {
          documentDate: DATE,
          supplierIds: [o.supplier, o.rival],
          lines: [
            { itemId: o.cement, quantity: '2', locationId: o.main, dimensions: { project: 'p2' } },
          ],
        },
        o.ctx,
      );
      await api.sendRfq({ id: rfq.id }, o.ctx);
      const rfqLine = first(rfq.lines).id;
      const live = await api.recordQuotation(
        {
          rfqId: rfq.id,
          partyId: o.supplier,
          validUntil: '2099-01-01',
          lines: [{ rfqLineId: rfqLine, quantity: '2', unitPrice: 5n }],
        },
        o.ctx,
      );
      const stale = await api.recordQuotation(
        {
          rfqId: rfq.id,
          partyId: o.rival,
          validUntil: '2026-03-02',
          lines: [{ rfqLineId: rfqLine, quantity: '2', unitPrice: 6n }],
        },
        o.ctx,
      );
      gate.today = '2026-03-01';
      try {
        await api.submitQuotation({ id: live.id }, o.ctx);
        await api.submitQuotation({ id: stale.id }, o.ctx);
      } finally {
        gate.today = undefined;
      }
      const quoteIds = async (input: Parameters<typeof api.listQuotations>[0]) =>
        (await api.listQuotations(input, o.ctx)).items.map((q) => q.id);
      expect(await quoteIds({ status: 'submitted' })).toEqual([live.id]);
      expect(await quoteIds({ status: 'expired' })).toEqual([stale.id]);
      expect(await quoteIds({ partyId: o.rival })).toEqual([stale.id]);
      expect(await quoteIds({ rfqId: rfq.id })).toHaveLength(2);
      expect(await quoteIds({ dimensions: { project: 'p2' } })).toHaveLength(2);
      expect(await quoteIds({ dimensions: { project: 'p1' } })).toEqual([]);
      expect((await api.getQuotation({ id: stale.id }, o.ctx)).status).toBe('expired');

      const comparison = await api.createComparison(
        {
          rfqId: rfq.id,
          lines: [{ rfqLineId: rfqLine, quotationLineId: first(live.lines).id, quantity: '2' }],
        },
        o.ctx,
      );
      const compared = await api.listComparisons({ rfqId: rfq.id, status: 'draft' }, o.ctx);
      expect(compared.items.map((c) => c.id)).toEqual([comparison.id]);
      expect(
        (await api.listComparisons({ dimensions: { project: 'p2' } }, o.ctx)).items,
      ).toHaveLength(1);
      expect((await api.listComparisons({ dimensions: { project: 'p1' } }, o.ctx)).items).toEqual(
        [],
      );

      const order = await openOrder(o, [{ itemId: o.cement, quantity: '3', unitPrice: 10n }]);
      const posted = await receive(o, order.id, [
        { orderLineId: first(order.lines).id, quantity: '3' },
      ]);
      const draft = await api.createReceipt(
        {
          orderId: order.id,
          locationId: o.main,
          postingDate: '2026-04-01',
          lines: [{ orderLineId: first(order.lines).id, quantityAccepted: '0.5' }],
        },
        o.ctx,
      );
      const receiptIds = async (input: Parameters<typeof api.listReceipts>[0]) =>
        (await api.listReceipts(input, o.ctx)).items.map((r) => r.id);
      expect(await receiptIds({ orderId: order.id })).toHaveLength(2);
      expect(await receiptIds({ status: 'draft' })).toEqual([draft.id]);
      expect(await receiptIds({ status: 'posted' })).toEqual([posted.id]);
      expect(await receiptIds({ from: '2026-03-31' })).toEqual([draft.id]);
      expect(await receiptIds({ to: '2026-03-31' })).toEqual([posted.id]);
      expect(await receiptIds({ locationId: o.main, dimensions: { project: 'p1' } })).toHaveLength(
        2,
      );
      expect(await receiptIds({ dimensions: { project: 'p2' } })).toEqual([]);

      const returned = await api.createSupplierReturn(
        {
          receiptId: posted.id,
          postingDate: '2026-03-20',
          lines: [{ receiptLineId: first(posted.lines).id, quantity: '1' }],
        },
        o.ctx,
      );
      const returns = await api.listSupplierReturns({ receiptId: posted.id }, o.ctx);
      expect(returns.items.map((r) => r.id)).toEqual([returned.id]);
      expect(
        (await api.listSupplierReturns({ dimensions: { project: 'p1' } }, o.ctx)).items,
      ).toHaveLength(1);
      expect(
        (await api.listSupplierReturns({ dimensions: { project: 'p2' } }, o.ctx)).items,
      ).toEqual([]);
    });

    it('has a GIN index on every line table that carries dimensions', async () => {
      const rows = await t.db.execute(
        sql`SELECT tablename FROM pg_indexes WHERE schemaname = 'cb_procurement' AND indexdef ILIKE '%USING gin%'`,
      );
      expect((rows.rows as { tablename: string }[]).map((r) => r.tablename).sort()).toEqual([
        'goods_receipt_line',
        'purchase_order_line',
        'purchase_requisition_line',
        'request_for_quotation_line',
      ]);
    });
  });
});

describe('procurement draft edits', () => {
  it('edits a draft requisition, replaces its lines, and refuses a stale version', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const req = await api.createRequisition(
      { documentDate: DATE, lines: [reqLine(o, '5'), reqLine(o, '7')] },
      o.ctx,
    );
    const edited = await api.updateRequisition(
      {
        id: req.id,
        rowVersion: req.rowVersion,
        documentDate: '2026-03-02',
        lines: [reqLine(o, '9')],
      },
      o.ctx,
    );
    expect(edited).toMatchObject({ rowVersion: 2, documentDate: '2026-03-02' });
    expect(edited.lines.map((l) => l.quantity)).toEqual(['9']);
    await expect(
      api.updateRequisition(
        { id: req.id, rowVersion: 1, documentDate: DATE, lines: [reqLine(o, '1')] },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_VERSION_CONFLICT' });
    // The create, replayed with its first content, is a different document now.
    const id = uuidv7();
    const input = { id, documentDate: DATE, lines: [reqLine(o, '3')] };
    await api.createRequisition(input, o.ctx);
    await api.updateRequisition(
      { id, rowVersion: 1, documentDate: DATE, lines: [reqLine(o, '4')] },
      o.ctx,
    );
    await expect(api.createRequisition(input, o.ctx)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('refuses an edit once the document left draft, and lets a rejected one be edited', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const req = await api.createRequisition(
      { documentDate: DATE, lines: [reqLine(o, '5')] },
      o.ctx,
    );
    const approved = await api.submitRequisition({ id: req.id }, o.ctx);
    await expect(
      api.updateRequisition(
        {
          id: req.id,
          rowVersion: approved.rowVersion,
          documentDate: DATE,
          lines: [reqLine(o, '1')],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_INVALID_TRANSITION' });

    const order = await api.createOrder(
      {
        partyId: o.supplier,
        documentDate: DATE,
        lines: [{ itemId: o.cement, quantity: '1', unitPrice: 10n, locationId: o.main }],
      },
      o.ctx,
    );
    const open = await api.submitOrder({ id: order.id }, o.ctx);
    await expect(
      api.updateOrder(
        {
          id: open.id,
          rowVersion: open.rowVersion,
          partyId: o.supplier,
          documentDate: DATE,
          lines: [{ itemId: o.cement, quantity: '2', unitPrice: 10n, locationId: o.main }],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_INVALID_TRANSITION' });
  });

  it('edits a draft order and keeps the old lines when a line check vetoes the edit', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const order = await api.createOrder(
      {
        partyId: o.supplier,
        documentDate: DATE,
        lines: [
          {
            itemId: o.cement,
            quantity: '2',
            unitPrice: 10n,
            locationId: o.main,
            dimensions: { project: 'p1' },
          },
        ],
      },
      o.ctx,
    );
    const edited = await api.updateOrder(
      {
        id: order.id,
        rowVersion: order.rowVersion,
        partyId: o.rival,
        documentDate: DATE,
        lines: [
          {
            itemId: o.cement,
            quantity: '3',
            unitPrice: 12n,
            locationId: o.main,
            dimensions: { project: 'p1' },
          },
        ],
      },
      o.ctx,
    );
    expect(edited).toMatchObject({ partyId: o.rival, rowVersion: 2 });
    expect(first(edited.lines)).toMatchObject({ quantity: '3', unitPrice: 12n });
    await expect(
      api.updateOrder(
        {
          id: order.id,
          rowVersion: 2,
          partyId: o.rival,
          documentDate: DATE,
          lines: [
            {
              itemId: o.cement,
              quantity: '9',
              unitPrice: 12n,
              locationId: o.main,
              taxCategory: 'forbidden',
              dimensions: { project: 'p2' },
            },
          ],
        },
        o.ctx,
      ),
    ).rejects.toThrow();
    const kept = await api.getOrder({ id: order.id }, o.ctx);
    expect(kept.rowVersion).toBe(2);
    expect(first(kept.lines)).toMatchObject({ quantity: '3' });
  });

  it('edits a draft RFQ with its suppliers, and a quotation only while the RFQ is sent', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const rfq = await api.createRfq(
      {
        documentDate: DATE,
        supplierIds: [o.supplier],
        lines: [{ itemId: o.cement, quantity: '2', locationId: o.main }],
      },
      o.ctx,
    );
    const edited = await api.updateRfq(
      {
        id: rfq.id,
        rowVersion: rfq.rowVersion,
        documentDate: DATE,
        supplierIds: [o.supplier, o.rival],
        lines: [{ itemId: o.cement, quantity: '5', locationId: o.main }],
      },
      o.ctx,
    );
    expect(edited.rowVersion).toBe(2);
    expect([...edited.supplierIds].sort()).toEqual([o.supplier, o.rival].sort());
    expect(first(edited.lines).quantity).toBe('5');

    await api.sendRfq({ id: rfq.id }, o.ctx);
    const sent = await api.getRfq({ id: rfq.id }, o.ctx);
    await expect(
      api.updateRfq(
        {
          id: rfq.id,
          rowVersion: sent.rowVersion,
          documentDate: DATE,
          supplierIds: [o.supplier],
          lines: [{ itemId: o.cement, quantity: '1' }],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_INVALID_TRANSITION' });

    const quote = await api.recordQuotation(
      {
        rfqId: rfq.id,
        partyId: o.supplier,
        validUntil: '2099-12-31',
        lines: [{ rfqLineId: first(sent.lines).id, quantity: '5', unitPrice: 100n }],
      },
      o.ctx,
    );
    const revised = await api.updateQuotation(
      {
        id: quote.id,
        rowVersion: quote.rowVersion,
        validUntil: '2099-06-30',
        lines: [{ rfqLineId: first(sent.lines).id, quantity: '5', unitPrice: 90n }],
      },
      o.ctx,
    );
    expect(revised).toMatchObject({ rowVersion: 2, validUntil: '2099-06-30', partyId: o.supplier });
    expect(first(revised.lines).unitPrice).toBe(90n);
    await api.submitQuotation({ id: quote.id }, o.ctx);
    await expect(
      api.updateQuotation(
        {
          id: quote.id,
          rowVersion: 3,
          validUntil: '2099-06-30',
          lines: [{ rfqLineId: first(sent.lines).id, quantity: '5', unitPrice: 80n }],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_INVALID_TRANSITION' });
  });

  it('edits a draft receipt while its order is open, and not a posted one', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '10', unitPrice: 10n }]);
    const line = first(order.lines).id;
    const draft = await api.createReceipt(
      {
        orderId: order.id,
        locationId: o.main,
        postingDate: '2026-03-05',
        lines: [{ orderLineId: line, quantityAccepted: '4' }],
      },
      o.ctx,
    );
    const edited = await api.updateReceipt(
      {
        id: draft.id,
        rowVersion: draft.rowVersion,
        locationId: o.main,
        postingDate: '2026-03-06',
        lines: [{ orderLineId: line, quantityAccepted: '6', quantityRejected: '1' }],
      },
      o.ctx,
    );
    expect(edited).toMatchObject({ rowVersion: 2, postingDate: '2026-03-06', orderId: order.id });
    expect(first(edited.lines)).toMatchObject({ quantityAccepted: '6', quantityRejected: '1' });
    const posted = await api.postReceipt({ id: draft.id }, o.ctx);
    await expect(
      api.updateReceipt(
        {
          id: draft.id,
          rowVersion: posted.rowVersion,
          postingDate: '2026-03-06',
          lines: [{ orderLineId: line, quantityAccepted: '1' }],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_INVALID_TRANSITION' });
  });
});

describe('procurement RFQ states', () => {
  /** A sent RFQ with one line and one submitted quotation. */
  async function sentRfq(o: Org) {
    const api = t.core.api.procurement;
    const rfq = await api.createRfq(
      {
        documentDate: DATE,
        supplierIds: [o.supplier],
        lines: [{ itemId: o.cement, quantity: '4', locationId: o.main }],
      },
      o.ctx,
    );
    await api.sendRfq({ id: rfq.id }, o.ctx);
    const quote = await api.recordQuotation(
      {
        rfqId: rfq.id,
        partyId: o.supplier,
        validUntil: '2099-12-31',
        lines: [{ rfqLineId: first(rfq.lines).id, quantity: '4', unitPrice: 100n }],
      },
      o.ctx,
    );
    return { rfq, quote };
  }

  it('cancels a draft or sent RFQ with a reason, once, and refuses a cancelled one a comparison', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const draft = await api.createRfq(
      { documentDate: DATE, lines: [{ itemId: o.cement, quantity: '1' }] },
      o.ctx,
    );
    const cancelled = await api.cancelRfq({ id: draft.id, reason: 'not needed' }, o.ctx);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.rowVersion).toBe(2);
    expect(await api.cancelRfq({ id: draft.id, reason: 'again' }, o.ctx)).toMatchObject({
      status: 'cancelled',
      rowVersion: 2,
    });
    const { rfq, quote } = await sentRfq(o);
    await api.submitQuotation({ id: quote.id }, o.ctx);
    await api.cancelRfq({ id: rfq.id, reason: 'withdrawn' }, o.ctx);
    await expect(
      api.createComparison(
        {
          rfqId: rfq.id,
          lines: [
            {
              rfqLineId: first(rfq.lines).id,
              quotationLineId: first(quote.lines).id,
              quantity: '4',
            },
          ],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_INVALID' });
    const reason = await t.db.execute(
      sql`SELECT cancel_reason FROM cb_procurement.request_for_quotation WHERE id = ${rfq.id}`,
    );
    expect(reason.rows[0]).toMatchObject({ cancel_reason: 'withdrawn' });
  });

  it('closes the RFQ on award, and refuses a second comparison and a late cancel', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const { rfq, quote } = await sentRfq(o);
    await api.submitQuotation({ id: quote.id }, o.ctx);
    const choose = {
      rfqId: rfq.id,
      lines: [
        { rfqLineId: first(rfq.lines).id, quotationLineId: first(quote.lines).id, quantity: '4' },
      ],
    };
    const first1 = await api.createComparison(choose, o.ctx);
    const second = await api.createComparison(choose, o.ctx);
    await api.submitComparison({ id: first1.id }, o.ctx);
    expect((await api.getRfq({ id: rfq.id }, o.ctx)).status).toBe('closed');
    await expect(api.submitComparison({ id: second.id }, o.ctx)).rejects.toMatchObject({
      code: 'PROCUREMENT_INVALID',
    });
    await expect(api.createComparison(choose, o.ctx)).rejects.toMatchObject({
      code: 'PROCUREMENT_INVALID',
    });
    await expect(api.cancelRfq({ id: rfq.id, reason: 'late' }, o.ctx)).rejects.toMatchObject({
      code: 'PROCUREMENT_INVALID_TRANSITION',
    });
  });

  it('refuses to cancel while a comparison waits for approval, and lets a rejected one go', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const { rfq, quote } = await sentRfq(o);
    await api.submitQuotation({ id: quote.id }, o.ctx);
    const comparison = await api.createComparison(
      {
        rfqId: rfq.id,
        lines: [
          {
            rfqLineId: first(rfq.lines).id,
            quotationLineId: first(quote.lines).id,
            quantity: '4',
            justification: 'only offer',
          },
        ],
      },
      o.ctx,
    );
    gate.holdOrders = false;
    // Hold the comparison through the test check for comparisons.
    gate.holdComparisons = true;
    try {
      const held = await api.submitComparison({ id: comparison.id }, o.ctx);
      expect(held.status).toBe('submitted');
      await expect(api.cancelRfq({ id: rfq.id, reason: 'x' }, o.ctx)).rejects.toMatchObject({
        code: 'PROCUREMENT_INVALID_TRANSITION',
      });
      await api.resumeComparison({ id: comparison.id, decision: 'rejected', reason: 'no' }, o.ctx);
      expect((await api.getComparison({ id: comparison.id }, o.ctx)).status).toBe('cancelled');
      expect((await api.cancelRfq({ id: rfq.id, reason: 'x' }, o.ctx)).status).toBe('cancelled');
    } finally {
      gate.holdComparisons = false;
    }
  });

  it('refuses a comparison that chooses a quotation still in draft', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const { rfq, quote } = await sentRfq(o);
    await expect(
      api.createComparison(
        {
          rfqId: rfq.id,
          lines: [
            {
              rfqLineId: first(rfq.lines).id,
              quotationLineId: first(quote.lines).id,
              quantity: '4',
            },
          ],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_INVALID' });
  });

  it('shows an expired offer as expired when the clock passes its date', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const { rfq, quote } = await sentRfq(o);
    await api.submitQuotation({ id: quote.id }, o.ctx);
    gate.today = '2100-01-01';
    try {
      const offers = first(await api.compareQuotations({ rfqId: rfq.id }, o.ctx)).offers;
      expect(first(offers)).toMatchObject({ status: 'expired', expired: true });
      expect((await api.getQuotation({ id: quote.id }, o.ctx)).status).toBe('expired');
    } finally {
      gate.today = undefined;
    }
    expect((await api.getQuotation({ id: quote.id }, o.ctx)).status).toBe('submitted');
  });
});

describe('requisition status', () => {
  it('counts what sits on RFQs and what is ordered, per line', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const req = await api.createRequisition(
      { documentDate: DATE, lines: [reqLine(o, '10'), reqLine(o, '4')] },
      o.ctx,
    );
    await api.submitRequisition({ id: req.id }, o.ctx);
    const status = async () => await api.requisitionStatus({ requisitionId: req.id }, o.ctx);
    expect((await status()).lines.map((l) => [l.requested, l.onRfqs, l.ordered])).toEqual([
      ['10', '0', '0'],
      ['4', '0', '0'],
    ]);

    const rfq = await api.createRfq(
      { documentDate: DATE, requisitionId: req.id, supplierIds: [o.supplier] },
      o.ctx,
    );
    expect((await status()).lines.map((l) => l.onRfqs)).toEqual(['10', '4']);
    await api.cancelRfq({ id: rfq.id, reason: 'redo' }, o.ctx);
    expect((await status()).lines.map((l) => l.onRfqs)).toEqual(['0', '0']);

    const draft = await api.createOrder(
      {
        partyId: o.supplier,
        documentDate: DATE,
        lines: [
          {
            requisitionLineId: first(req.lines).id,
            itemId: o.cement,
            quantity: '6',
            unitPrice: 10n,
            locationId: o.main,
          },
        ],
      },
      o.ctx,
    );
    expect((await status()).lines.map((l) => l.ordered)).toEqual(['0', '0']);
    await api.submitOrder({ id: draft.id }, o.ctx);
    const after = await status();
    expect(after.status).toBe('approved');
    expect(after.lines.map((l) => l.ordered)).toEqual(['6', '0']);
  });

  it("keeps one tenant's requisition out of another tenant's status", async () => {
    const o = await newOrg();
    const other = await newOrg();
    const req = await t.core.api.procurement.createRequisition(
      { documentDate: DATE, lines: [reqLine(o, '1')] },
      o.ctx,
    );
    await expect(
      t.core.api.procurement.requisitionStatus({ requisitionId: req.id }, other.ctx),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

function cementLines(o: Org, quantity: string) {
  const line = { itemId: o.cement, quantity, unitPrice: 500n, locationId: o.main };
  return [{ ...line, dimensions: { project: 'p1' } }];
}

/** An open order for cement with one posted receipt. */
async function receivedOrder(o: Org, ordered: string, received: string) {
  const order = await openOrder(o, [{ itemId: o.cement, quantity: ordered, unitPrice: 500n }]);
  const receipt = await receive(o, order.id, [
    { orderLineId: first(order.lines).id, quantity: received },
  ]);
  return { order, receipt, receiptLineId: first(receipt.lines).id };
}

async function billCement(o: Org, receiptLineId: string, quantity: string) {
  return bill(o, [{ receiptLineId, quantity, unitPrice: 500n }]);
}

async function returnCement(o: Org, receiptId: string, receiptLineId: string, quantity: string) {
  const api = t.core.api.procurement;
  const draft = await api.createSupplierReturn(
    { receiptId, postingDate: '2026-03-12', lines: [{ receiptLineId, quantity }] },
    o.ctx,
  );
  return api.postSupplierReturn({ id: draft.id }, o.ctx);
}

async function held(o: Org, budgetId: string) {
  const { committed, consumed } = await budgetLine(o, budgetId);
  return { committed, consumed };
}

describe('budget holds through a short close', () => {
  it('bills the received part after a short close', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const { order, receiptLineId } = await receivedOrder(o, '10', '6');
    await t.core.api.procurement.closeOrder({ id: order.id }, o.ctx);
    expect(await held(o, plan.id)).toEqual({ committed: '3000', consumed: '0' });

    await billCement(o, receiptLineId, '6');
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '3000' });
  });

  it('keeps no more than the order held when more arrived', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    await t.core.api.procurement.configure({ receiptTolerancePct: 5 }, o.ctx);
    const { order, receiptLineId } = await receivedOrder(o, '100', '105');
    await t.core.api.procurement.closeOrder({ id: order.id }, o.ctx);
    expect(await held(o, plan.id)).toEqual({ committed: '50000', consumed: '0' });

    await billCement(o, receiptLineId, '105');
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '52500' });
  });

  it('releases the hold when the receipt is reversed', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const { order, receipt } = await receivedOrder(o, '10', '6');
    await t.core.api.procurement.closeOrder({ id: order.id }, o.ctx);
    await t.core.api.procurement.reverseReceipt({ id: receipt.id }, o.ctx);
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '0' });
  });

  it('releases the returned part of goods not yet billed', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const { order, receipt, receiptLineId } = await receivedOrder(o, '10', '6');
    await t.core.api.procurement.closeOrder({ id: order.id }, o.ctx);
    await returnCement(o, receipt.id, receiptLineId, '2');
    expect(await held(o, plan.id)).toEqual({ committed: '2000', consumed: '0' });

    await billCement(o, receiptLineId, '4');
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '2000' });
  });

  it('keeps the unbilled goods held when billed goods go back', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const api = t.core.api.procurement;
    const { order, receipt, receiptLineId } = await receivedOrder(o, '10', '6');
    await billCement(o, receiptLineId, '4');
    await api.closeOrder({ id: order.id }, o.ctx);
    expect(await held(o, plan.id)).toEqual({ committed: '1000', consumed: '2000' });

    // The debit note takes back 2 of the 4 billed. The other 2 still wait for their bill.
    await returnCement(o, receipt.id, receiptLineId, '2');
    expect(await held(o, plan.id)).toEqual({ committed: '1000', consumed: '1000' });
    expect(first(await api.openReceipts({ orderId: order.id }, o.ctx)).openQuantity).toBe('2');

    await billCement(o, receiptLineId, '2');
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '2000' });
  });

  it('leaves no rounding rest held after the last bill', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '1', unitPrice: 5n }]);
    const receipt = await receive(o, order.id, [
      { orderLineId: first(order.lines).id, quantity: '1' },
    ]);
    await t.core.api.procurement.closeOrder({ id: order.id }, o.ctx);
    // Each half is 2.5 minor units and rounds to 2, so the two bills take 4 of the 5 held.
    const line = { receiptLineId: first(receipt.lines).id, quantity: '0.5', unitPrice: 5n };
    await bill(o, [line]);
    await bill(o, [line]);
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '4' });
  });
});

describe('billing against a budget hold', () => {
  it('bills a receipt that is above the order but in tolerance', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    await t.core.api.procurement.configure({ receiptTolerancePct: 5 }, o.ctx);
    const { receiptLineId } = await receivedOrder(o, '100', '105');
    await billCement(o, receiptLineId, '105');
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '52500' });
  });

  it('records a second bill as actual once the first used the whole hold', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    await t.core.api.procurement.configure({ receiptTolerancePct: 5 }, o.ctx);
    const { receiptLineId } = await receivedOrder(o, '100', '105');
    await billCement(o, receiptLineId, '100');
    await billCement(o, receiptLineId, '5');
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '52500' });
  });
});

async function reverseBill(o: Org, billId: string) {
  return t.core.api.accounting.reverseDocument(
    { documentType: 'accounting.purchaseBill', id: billId },
    o.ctx,
  );
}

describe('a reversed bill', () => {
  it('gives the budget back and holds the order again, so it can be billed again', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const { receiptLineId } = await receivedOrder(o, '10', '10');
    const before = await held(o, plan.id);
    const posted = await billCement(o, receiptLineId, '10');
    await reverseBill(o, posted.billId);
    await reverseBill(o, posted.billId);
    expect(await held(o, plan.id)).toEqual(before);

    await billCement(o, receiptLineId, '10');
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '5000' });
  });

  it('gives back only its own part of an order billed twice, at another price', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    await t.core.api.procurement.configure({ priceTolerancePct: 50 }, o.ctx);
    const { receiptLineId } = await receivedOrder(o, '10', '10');
    await billCement(o, receiptLineId, '4');
    const before = await held(o, plan.id);
    const second = await bill(o, [{ receiptLineId, quantity: '6', unitPrice: 600n }]);
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '5600' });
    await reverseBill(o, second.billId);
    expect(await held(o, plan.id)).toEqual(before);
  });

  it('holds what is owed on a closed order, whether billed before or after the close', async () => {
    for (const closeFirst of [true, false]) {
      const o = await newOrg();
      const plan = await materialsBudget(o);
      const api = t.core.api.procurement;
      const { order, receiptLineId } = await receivedOrder(o, '10', '6');
      if (closeFirst) await api.closeOrder({ id: order.id }, o.ctx);
      const posted = await billCement(o, receiptLineId, '6');
      if (!closeFirst) await api.closeOrder({ id: order.id }, o.ctx);
      expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '3000' });
      await reverseBill(o, posted.billId);
      expect(await held(o, plan.id)).toEqual({ committed: '3000', consumed: '0' });
    }
  });

  it('frees an order billed before receipt to be amended or cancelled', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const api = t.core.api.procurement;
    await api.configure({ billBeforeReceipt: 'nonStock' }, o.ctx);
    const order = await openOrder(o, [
      { itemId: o.service, accountId: o.acct['5400'] ?? '', quantity: '10', unitPrice: 500n },
    ]);
    const posted = await bill(o, [
      { orderLineId: first(order.lines).id, quantity: '10', unitPrice: 500n },
    ]);
    await reverseBill(o, posted.billId);
    expect(await held(o, plan.id)).toEqual({ committed: '5000', consumed: '0' });
    await api.cancelOrder({ id: order.id }, o.ctx);
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '0' });
  });

  it('gives back a direct purchase, and a bill that no order stands behind', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const line = { quantity: '10', unitPrice: 500n, dimensions: { project: 'p1' } };
    const direct = await t.core.api.procurement.directPurchase(
      {
        partyId: o.supplier,
        locationId: o.main,
        postingDate: '2026-03-10',
        lines: [{ ...line, itemId: o.cement }],
      },
      o.ctx,
    );
    expect((await held(o, plan.id)).consumed).toBe('5000');
    await reverseBill(o, direct.billId);
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '0' });

    // A bill made in accounting is counted from the general ledger, and so is its reversal.
    const plain = await t.core.api.accounting.createPurchaseBill(
      {
        partyId: o.supplier,
        documentDate: '2026-03-10',
        currency: 'USD',
        lines: [
          {
            quantity: '1',
            unitPrice: '700',
            amount: 700n,
            account: { id: o.acct['5400'] ?? '' },
            dimensions: { project: 'p1' },
          },
        ],
      },
      o.ctx,
    );
    await t.core.api.accounting.submitDocument(
      { documentType: 'accounting.purchaseBill', id: plain.id },
      o.ctx,
    );
    expect((await held(o, plan.id)).consumed).toBe('700');
    await reverseBill(o, plain.id);
    expect((await held(o, plan.id)).consumed).toBe('0');
  });
});

describe('amending an order', () => {
  it('refuses to amend or cancel an order billed before receipt', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const api = t.core.api.procurement;
    await api.configure({ billBeforeReceipt: 'nonStock' }, o.ctx);
    const service = {
      itemId: o.service,
      accountId: o.acct['5400'] ?? '',
      quantity: '10',
      unitPrice: 500n,
    };
    const order = await openOrder(o, [service]);
    const change = { id: order.id, lines: [{ ...service, dimensions: { project: 'p1' } }] };
    const billLine = { orderLineId: first(order.lines).id, quantity: '10', unitPrice: 500n };

    // A draft bill blocks the change until it is cancelled.
    const draft = await api.createBill(
      { partyId: o.supplier, documentDate: '2026-03-10', lines: [billLine] },
      o.ctx,
    );
    await expect(api.amendOrder(change, o.ctx)).rejects.toMatchObject({
      code: 'PROCUREMENT_INVALID',
      params: { reason: 'billed' },
    });
    await t.core.api.accounting.cancelDocument(
      { documentType: 'accounting.purchaseBill', id: draft.billId },
      o.ctx,
    );
    expect((await api.amendOrder(change, o.ctx)).status).toBe('draft');
    const reopened = await api.submitOrder({ id: order.id }, o.ctx);

    await bill(o, [{ ...billLine, orderLineId: first(reopened.lines).id }]);
    for (const call of [
      () => api.amendOrder(change, o.ctx),
      () => api.cancelOrder({ id: order.id }, o.ctx),
    ]) {
      await expect(call()).rejects.toMatchObject({ params: { reason: 'billed' } });
    }
    expect(await held(o, plan.id)).toEqual({ committed: '0', consumed: '5000' });
  });

  it('leaves the order open when its supplier is blocked', async () => {
    const o = await newOrg();
    const plan = await materialsBudget(o);
    const api = t.core.api;
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '1', unitPrice: 500n }]);
    const { version } = await api.party.get({ partyId: o.supplier }, o.ctx);
    await api.party.setStatus({ partyId: o.supplier, version, status: 'blocked' }, o.ctx);
    await expect(
      api.procurement.amendOrder({ id: order.id, lines: cementLines(o, '100') }, o.ctx),
    ).rejects.toMatchObject({ code: 'PROCUREMENT_SUPPLIER_BLOCKED' });
    expect((await api.procurement.getOrder({ id: order.id }, o.ctx)).status).toBe('open');
    expect((await budgetLine(o, plan.id)).committed).toBe('500');
  });

  it('keeps the supplier and the ordered quantity of a rejected amendment', async () => {
    const o = await newOrg();
    await materialsBudget(o);
    const api = t.core.api.procurement;
    const requisition = await api.createRequisition(
      {
        documentDate: DATE,
        lines: [{ ...first(cementLines(o, '10')), estimatedPrice: 500n }],
      },
      o.ctx,
    );
    await api.submitRequisition({ id: requisition.id }, o.ctx);
    const lines = [
      { ...first(cementLines(o, '10')), requisitionLineId: first(requisition.lines).id },
    ];
    const draft = await api.createOrder({ partyId: o.supplier, documentDate: DATE, lines }, o.ctx);
    const ordered = async () =>
      first((await api.requisitionStatus({ requisitionId: requisition.id }, o.ctx)).lines).ordered;
    expect(await ordered()).toBe('0');
    await api.submitOrder({ id: draft.id }, o.ctx);
    await api.amendOrder({ id: draft.id, lines }, o.ctx);
    expect(await ordered()).toBe('10');
    gate.holdOrders = true;
    await api.submitOrder({ id: draft.id }, o.ctx);
    gate.holdOrders = false;
    const rejected = await api.resumeOrder({ id: draft.id, decision: 'rejected' }, o.ctx);
    expect(rejected.status).toBe('draft');
    expect(await ordered()).toBe('10');

    const edit = { id: draft.id, rowVersion: rejected.rowVersion, documentDate: DATE, lines };
    await expect(api.updateOrder({ ...edit, partyId: o.rival }, o.ctx)).rejects.toMatchObject({
      params: { reason: 'party' },
    });
    expect((await api.updateOrder({ ...edit, partyId: o.supplier }, o.ctx)).number).toBe(
      rejected.number,
    );
    await api.cancelOrder({ id: draft.id }, o.ctx);
    expect(await ordered()).toBe('0');
  });
});

describe('outputs a host would otherwise read from the tables', () => {
  it('gives the requisition of an RFQ line, quotation times and receipts by supplier', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const requisition = await api.createRequisition(
      {
        documentDate: DATE,
        lines: [{ ...first(cementLines(o, '10')), estimatedPrice: 500n }],
      },
      o.ctx,
    );
    await api.submitRequisition({ id: requisition.id }, o.ctx);
    const rfq = await api.createRfq(
      { documentDate: DATE, requisitionId: requisition.id, supplierIds: [o.supplier] },
      o.ctx,
    );
    expect(first(rfq.lines).requisitionId).toBe(requisition.id);
    expect(first(first((await api.listRfqs({}, o.ctx)).items).lines).requisitionId).toBe(
      requisition.id,
    );
    await api.sendRfq({ id: rfq.id }, o.ctx);
    const quote = await api.recordQuotation(
      {
        rfqId: rfq.id,
        partyId: o.supplier,
        validUntil: '2027-01-01',
        leadTimeDays: 14,
        lines: [{ rfqLineId: first(rfq.lines).id, quantity: '10', unitPrice: 500n }],
      },
      o.ctx,
    );
    expect(quote.leadTimeDays).toBe(14);
    expect(quote.createdAt).toBeInstanceOf(Date);

    await receivedOrder(o, '1', '1');
    const mine = await api.listReceipts({ partyId: o.supplier }, o.ctx);
    expect(mine.items).toHaveLength(1);
    expect((await api.listReceipts({ partyId: o.rival }, o.ctx)).items).toEqual([]);
  });
});
