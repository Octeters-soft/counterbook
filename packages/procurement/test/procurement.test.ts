// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accounting, coaTemplatesPoint, dimensionsPoint } from '@counterbook/accounting';
import type { ChartOfAccountsTemplate } from '@counterbook/accounting';
import { budget } from '@counterbook/budget';
import { contribute, definePlugin, uuidv7 } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import { inventory } from '@counterbook/inventory';
import { item } from '@counterbook/item';
import { ledger } from '@counterbook/ledger';
import { party } from '@counterbook/party';
import { createTestCore, testAuthorizer, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { sql } from 'drizzle-orm';
import fc from 'fast-check';
import { lineChecksPoint, procurement, submissionChecksPoint } from '../src/index.js';

const PROJECTS = ['p1', 'p2'];
const gate = { holdOrders: false };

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
    sql`SELECT count(*)::int AS n FROM oc_core.event_log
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

  it('amends an open order by moving its budget hold', async () => {
    const o = await newOrg();
    const api = t.core.api.procurement;
    const plan = await materialsBudget(o);
    const order = await openOrder(o, [{ itemId: o.cement, quantity: '10', unitPrice: 500n }]);
    expect((await budgetLine(o, plan.id)).committed).toBe('5000');
    const amended = await api.amendOrder(
      {
        id: order.id,
        lines: [
          {
            itemId: o.cement,
            quantity: '20',
            unitPrice: 500n,
            locationId: o.main,
            dimensions: { project: 'p1' },
          },
        ],
      },
      o.ctx,
    );
    expect(amended.revision).toBe(2);
    expect((await budgetLine(o, plan.id)).committed).toBe('10000');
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
    expect(await api.listOrders({}, other.ctx)).toEqual([]);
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
