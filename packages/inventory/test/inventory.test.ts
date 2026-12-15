// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accounting, coaTemplatesPoint, dimensionsPoint } from '@counterbook/accounting';
import type { ChartOfAccountsTemplate } from '@counterbook/accounting';
import { contribute, definePlugin } from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import { item } from '@counterbook/item';
import { ledger } from '@counterbook/ledger';
import { party } from '@counterbook/party';
import { createTestCore, testAuthorizer, testCallContext, testUser } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { sql } from 'drizzle-orm';
import fc from 'fast-check';
import { inventory, issuePurposesPoint, submissionChecksPoint } from '../src/index.js';

const SITES = ['north', 'south'];
const holdAbove = { amount: 1_000_000n };

const template: ChartOfAccountsTemplate = {
  id: 'inventory-test',
  label: 'Inventory test chart',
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
      key: 'stockRaw',
      code: '1310',
      name: 'Raw materials',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    {
      key: 'stockSouth',
      code: '1320',
      name: 'Stock south',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    {
      key: 'transit',
      code: '1350',
      name: 'Stock in transit',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    { key: 'liabilities', code: '2000', name: 'Liabilities', type: 'liability', isGroup: true },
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
      key: 'consumption',
      code: '5400',
      name: 'Consumption',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'adjust',
      code: '5500',
      name: 'Stock adjustments',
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
      key: 'cogs',
      code: '5700',
      name: 'Cost of sales',
      type: 'expense',
      subtype: 'costOfSales',
      parentKey: 'expenses',
    },
    {
      key: 'shrink',
      code: '5800',
      name: 'Shrinkage',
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
    retainedEarnings: 're',
    openingBalanceEquity: 'obe',
    rounding: 'rounding',
    'inventory.inTransit': 'transit',
    'inventory.stock': 'stock',
    'inventory.consumption': 'consumption',
    'inventory.adjustment': 'adjust',
    'inventory.wastage': 'wastage',
  },
};

const plugins = [
  ledger({ autoRollup: false }),
  party(),
  accounting(),
  item(),
  inventory(),
  definePlugin({
    id: 'inventory-test',
    version: '0.0.0',
    dependsOn: { inventory: '*', accounting: '*' },
    contributes: [
      contribute(coaTemplatesPoint, template),
      contribute(dimensionsPoint, {
        key: 'site',
        label: 'test.site',
        validate: (_ctx, values) => Promise.resolve(values.filter((v) => !SITES.includes(v))),
        list: () => Promise.resolve(SITES.map((s) => ({ value: s, label: s }))),
      }),
      contribute(issuePurposesPoint, { id: 'sale', account: { code: '5700' } }),
      contribute(issuePurposesPoint, {
        id: 'split',
        requiredDimensions: ['site'],
        // Half to cost of sales, the rest to consumption.
        counterLines: (_ctx, issue) => {
          const total = issue.lines.reduce((s, l) => s + l.value, 0n);
          const half = total / 2n;
          return Promise.resolve([
            { account: { code: '5700' }, amount: half },
            { account: { code: '5400' }, amount: total - half },
          ]);
        },
      }),
      contribute(submissionChecksPoint, {
        id: 'inventory-test.large',
        documentTypes: ['inventory.issue', 'inventory.count'],
        check: (_ctx, subject) =>
          Promise.resolve(
            subject.amount > holdAbove.amount
              ? { decision: 'hold', reason: 'large' }
              : { decision: 'proceed' },
          ),
      }),
    ],
  }),
  // Everyone may do everything, except that only managers may backdate.
  testAuthorizer(
    (permission, actor) =>
      permission !== 'inventory.backdate' ||
      (actor.type === 'user' && actor.userId.startsWith('manager')),
  ),
] as const;

let t: TestCore<typeof plugins>;
beforeAll(async () => {
  t = await createTestCore({ plugins, poolSize: 10 });
});
afterAll(async () => {
  await t.close();
});

interface Org {
  ctx: CallContext;
  /** The same organization, as a user who may backdate. */
  manager: CallContext;
  acct: Record<string, string>;
  kg: string;
  g: string;
  bag: string;
  rice: string;
  flour: string;
  service: string;
  main: string;
  south: string;
  group: string;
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
  const applied = await api.accounting.applyCoaTemplate({ templateId: 'inventory-test' }, ctx);
  const acct: Record<string, string> = {};
  for (const a of applied.accounts) acct[a.code] = a.id;
  const kg = await api.item.createUnit({ code: 'kg', name: 'Kilogram' }, ctx);
  const g = await api.item.createUnit({ code: 'g', name: 'Gram' }, ctx);
  const bag = await api.item.createUnit({ code: 'bag', name: 'Bag' }, ctx);
  await api.item.setUnitConversion({ fromUnitId: kg.id, toUnitId: g.id, factor: '1000' }, ctx);
  const raw = await api.item.createCategory({ code: 'RAW', name: 'Raw' }, ctx);
  const rice = await api.item.createItem(
    { type: 'stock', name: 'Rice', stockUnitId: kg.id, purchaseUnitId: bag.id },
    ctx,
  );
  await api.item.setItemUnitConversion(
    { itemId: rice.id, fromUnitId: bag.id, toUnitId: kg.id, factor: '25' },
    ctx,
  );
  const flour = await api.item.createItem(
    { type: 'stock', name: 'Flour', categoryId: raw.id, stockUnitId: kg.id },
    ctx,
  );
  const service = await api.item.createItem({ type: 'service', name: 'Cleaning' }, ctx);
  const group = await api.inventory.createLocation(
    { code: 'WH', name: 'Warehouses', isGroup: true },
    ctx,
  );
  const main = await api.inventory.createLocation(
    { code: 'MAIN', name: 'Main store', parentId: group.id, dimensions: { site: 'north' } },
    ctx,
  );
  const south = await api.inventory.createLocation(
    { code: 'SOUTH', name: 'South store', parentId: group.id, dimensions: { site: 'south' } },
    ctx,
  );
  return {
    ctx,
    manager: { ...ctx, actor: testUser('manager_1') },
    acct,
    kg: kg.id,
    g: g.id,
    bag: bag.id,
    rice: rice.id,
    flour: flour.id,
    service: service.id,
    main: main.id,
    south: south.id,
    group: group.id,
  };
}

async function receive(
  o: Org,
  lines: { itemId: string; quantity: string; unitCost?: string; value?: bigint; unitId?: string }[],
  date = '2026-03-01',
  locationId = o.main,
  ctx = o.ctx,
) {
  const mv = await t.core.api.inventory.createMovement(
    {
      kind: 'receipt',
      locationId,
      postingDate: date,
      offsetAccount: { code: '2150' },
      lines,
    },
    ctx,
  );
  return t.core.api.inventory.postMovement({ movementId: mv.id }, ctx);
}

async function fifoItem(o: Org, name: string): Promise<string> {
  const created = await t.core.api.item.createItem(
    { type: 'stock', name, stockUnitId: o.kg, valuationMethod: 'fifo' },
    o.ctx,
  );
  return created.id;
}

/** The open FIFO layers of an item at a location, summed. */
async function layers(o: Org, itemId: string, locationId = o.main) {
  const rows = await t.core.api.ledger.balances(
    { book: 'stock', accountPrefix: `stock:layer:${locationId}:${itemId}:`, nonZero: true },
    o.ctx,
  );
  let value = 0n;
  let units = 0n;
  for (const r of rows) {
    if (r.asset === 'USD/2') value += r.posted;
    else units += r.posted;
  }
  return { value, units, count: new Set(rows.map((r) => r.account)).size };
}

async function issue(
  o: Org,
  lines: {
    itemId: string;
    quantity: string;
    dimensions?: Record<string, string>;
    reservationId?: string;
  }[],
  extra: { date?: string; purpose?: string; locationId?: string; ctx?: CallContext } = {},
) {
  const mv = await t.core.api.inventory.createMovement(
    {
      kind: 'issue',
      locationId: extra.locationId ?? o.main,
      postingDate: extra.date ?? '2026-03-10',
      ...(extra.purpose ? { purpose: extra.purpose } : {}),
      lines,
    },
    extra.ctx ?? o.ctx,
  );
  return t.core.api.inventory.postMovement({ movementId: mv.id }, extra.ctx ?? o.ctx);
}

async function gl(o: Org, code: string): Promise<bigint> {
  const rows = await t.core.api.ledger.balances(
    { book: 'gl', accountPrefix: `acct:${o.acct[code] ?? ''}`, asset: 'USD/2' },
    o.ctx,
  );
  return rows.reduce((s, r) => s + r.posted, 0n);
}

async function onHand(o: Org, itemId: string, locationId = o.main) {
  const rows = await t.core.api.inventory.onHand({ itemId, locationId }, o.ctx);
  return rows[0] ?? { quantity: '0.000000', value: 0n };
}

async function reconciled(o: Org) {
  const r = await t.core.api.inventory.stockReconciliation({}, o.ctx);
  expect(r.difference).toBe(0n);
  return r;
}

describe('inventory: moving average', () => {
  it('values receipts and issues per item and location, and the GL matches the stock book', async () => {
    const o = await newOrg();
    const r1 = await receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '2.50' }]);
    expect(r1.status).toBe('posted');
    expect(r1.number).toMatch(/^GRN-FY26-\d{5}$/);
    expect(r1.lines[0]?.value).toBe(2500n);
    expect(r1.postedEntryId).not.toBeNull();
    // Two bags of 25 kg for 100.00: the stock unit is kg.
    const r2 = await receive(
      o,
      [{ itemId: o.rice, quantity: '2', unitId: o.bag, value: 10000n }],
      '2026-03-02',
    );
    expect(r2.lines[0]?.quantityInStockUnit).toBe('50.000000');
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '60.000000', value: 12500n });

    const i1 = await issue(o, [{ itemId: o.rice, quantity: '7' }]);
    // 12500 × 7 / 60 = 1458.33 → 1458
    expect(i1.lines[0]?.value).toBe(-1458n);
    expect(i1.number).toMatch(/^ISS-FY26-\d{5}$/);
    const i2 = await issue(o, [{ itemId: o.rice, quantity: '53' }]);
    // The last unit takes the last cent.
    expect(i2.lines[0]?.value).toBe(-(12500n - 1458n));
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '0.000000', value: 0n });

    expect(await gl(o, '1300')).toBe(0n);
    expect(await gl(o, '2150')).toBe(-12500n);
    expect(await gl(o, '5400')).toBe(12500n);
    await reconciled(o);

    // Consumption carries the location's site; the stock book's flow account too.
    const site = await t.core.api.ledger.getBalance(
      {
        book: 'stock',
        account: 'stock:flow:issue',
        asset: 'USD/2',
        dimensions: { site: 'north' },
      },
      o.ctx,
    );
    expect(site.posted).toBe(12500n);
  });

  it('refuses what it cannot value or hold', async () => {
    const o = await newOrg();
    await receive(o, [{ itemId: o.rice, quantity: '5', unitCost: '1' }]);
    await expect(issue(o, [{ itemId: o.rice, quantity: '6' }])).rejects.toMatchObject({
      code: 'INVENTORY_INSUFFICIENT_STOCK',
    });
    await expect(
      receive(o, [{ itemId: o.service, quantity: '1', unitCost: '1' }]),
    ).rejects.toMatchObject({ code: 'INVENTORY_ITEM_NOT_TRACKED' });
    await expect(
      issue(o, [{ itemId: o.rice, quantity: '1' }], { date: '2026-02-01' }),
    ).rejects.toMatchObject({ code: 'STOCK_BACKDATED', params: { latest: '2026-03-01' } });
    // 0.0001 g is 0.0000001 kg: seven decimals in the stock unit.
    await expect(
      t.core.api.inventory.createMovement(
        {
          kind: 'issue',
          locationId: o.main,
          postingDate: '2026-03-10',
          lines: [{ itemId: o.rice, quantity: '0.0001', unitId: o.g }],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'INVENTORY_PRECISION' });
    await expect(receive(o, [{ itemId: o.rice, quantity: '1' }])).rejects.toMatchObject({
      code: 'INVENTORY_NO_COST',
    });
    await expect(
      receive(o, [{ itemId: o.rice, quantity: '1', unitCost: '1' }], '2026-03-05', o.group),
    ).rejects.toMatchObject({ code: 'INVENTORY_INVALID', params: { reason: 'group_location' } });
    const loc = await t.core.api.inventory.getLocation({ locationId: o.south }, o.ctx);
    await t.core.api.inventory.updateLocation(
      { locationId: o.south, version: loc.version, status: 'inactive' },
      o.ctx,
    );
    await expect(
      receive(o, [{ itemId: o.rice, quantity: '1', unitCost: '1' }], '2026-03-05', o.south),
    ).rejects.toMatchObject({ code: 'INVENTORY_LOCATION_INACTIVE' });
    await expect(
      t.core.api.inventory.createLocation({ code: 'BIN', name: 'Bin', parentId: o.main }, o.ctx),
    ).rejects.toMatchObject({ code: 'INVENTORY_INVALID', params: { reason: 'parent_not_group' } });
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '5.000000', value: 500n });
  });

  it('lets only one of two concurrent issues take the last unit', async () => {
    const o = await newOrg();
    await receive(o, [{ itemId: o.rice, quantity: '1', unitCost: '3' }]);
    const results = await Promise.allSettled([
      issue(o, [{ itemId: o.rice, quantity: '1' }]),
      issue(o, [{ itemId: o.rice, quantity: '1' }]),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'INVENTORY_INSUFFICIENT_STOCK',
    });
    await reconciled(o);
  });
});

describe('inventory: accounts', () => {
  it('resolves the stock account item → category → location → mapping', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    const flour = await t.core.api.item.getItem({ itemId: o.flour }, o.ctx);
    await api.setStockAccount(
      {
        appliesTo: 'category',
        appliesToId: flour.categoryId ?? '',
        accountId: o.acct['1310'] ?? '',
      },
      o.ctx,
    );
    await api.setStockAccount(
      { appliesTo: 'location', appliesToId: o.south, accountId: o.acct['1320'] ?? '' },
      o.ctx,
    );
    await expect(
      api.setStockAccount(
        { appliesTo: 'item', appliesToId: o.rice, accountId: o.acct['5400'] ?? '' },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'INVENTORY_INVALID', params: { reason: 'not_stock_account' } });
    await receive(o, [
      { itemId: o.flour, quantity: '10', unitCost: '1' },
      { itemId: o.rice, quantity: '10', unitCost: '2' },
    ]);
    await receive(o, [{ itemId: o.rice, quantity: '1', unitCost: '5' }], '2026-03-01', o.south);
    // Flour follows its category even at a location with its own account.
    await receive(o, [{ itemId: o.flour, quantity: '1', unitCost: '7' }], '2026-03-01', o.south);
    expect(await gl(o, '1310')).toBe(1000n + 700n);
    expect(await gl(o, '1300')).toBe(2000n);
    expect(await gl(o, '1320')).toBe(500n);
    await reconciled(o);
  });

  it('posts adjustments and wastage to their reasons, and issues to their purposes', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    await api.upsertReason({ code: 'found', name: 'Found in count', direction: 'both' }, o.ctx);
    await api.upsertReason(
      { code: 'theft', name: 'Theft', direction: 'out', account: { code: '5800' } },
      o.ctx,
    );
    await api.upsertReason({ code: 'spoiled', name: 'Spoiled', direction: 'out' }, o.ctx);
    // An adjustment in with no stock and no cost has nothing to value it by.
    const noCost = await api.createMovement(
      {
        kind: 'adjustment',
        direction: 'in',
        reasonCode: 'found',
        locationId: o.main,
        postingDate: '2026-03-01',
        lines: [{ itemId: o.rice, quantity: '1' }],
      },
      o.ctx,
    );
    await expect(api.postMovement({ movementId: noCost.id }, o.ctx)).rejects.toMatchObject({
      code: 'INVENTORY_NO_COST',
    });
    await api.cancelMovement({ movementId: noCost.id }, o.ctx);
    await receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '3' }]);
    const found = await api.createMovement(
      {
        kind: 'adjustment',
        direction: 'in',
        reasonCode: 'found',
        locationId: o.main,
        postingDate: '2026-03-02',
        lines: [{ itemId: o.rice, quantity: '2' }],
      },
      o.ctx,
    );
    // At the current average, 3.00.
    expect((await api.postMovement({ movementId: found.id }, o.ctx)).lines[0]?.value).toBe(600n);
    expect(await gl(o, '5500')).toBe(-600n);
    await expect(
      api.createMovement(
        {
          kind: 'adjustment',
          direction: 'in',
          reasonCode: 'theft',
          locationId: o.main,
          postingDate: '2026-03-02',
          lines: [{ itemId: o.rice, quantity: '1' }],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'INVENTORY_INVALID', params: { reason: 'reason_direction' } });
    const theft = await api.createMovement(
      {
        kind: 'adjustment',
        direction: 'out',
        reasonCode: 'theft',
        locationId: o.main,
        postingDate: '2026-03-03',
        lines: [{ itemId: o.rice, quantity: '1' }],
      },
      o.ctx,
    );
    await api.postMovement({ movementId: theft.id }, o.ctx);
    expect(await gl(o, '5800')).toBe(300n);
    const spoiled = await api.createMovement(
      {
        kind: 'wastage',
        reasonCode: 'spoiled',
        locationId: o.main,
        postingDate: '2026-03-03',
        lines: [{ itemId: o.rice, quantity: '1' }],
      },
      o.ctx,
    );
    await api.postMovement({ movementId: spoiled.id }, o.ctx);
    expect(await gl(o, '5600')).toBe(300n);

    await issue(o, [{ itemId: o.rice, quantity: '2' }], { purpose: 'sale', date: '2026-03-04' });
    expect(await gl(o, '5700')).toBe(600n);
    // A purpose that builds its own lines, and requires a site on every line.
    await expect(
      t.core.api.inventory.createMovement(
        {
          kind: 'issue',
          purpose: 'nope',
          locationId: o.main,
          postingDate: '2026-03-04',
          lines: [{ itemId: o.rice, quantity: '1' }],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({
      code: 'INVENTORY_INVALID',
      params: { reason: 'unknown_purpose:nope' },
    });
    const split = await issue(o, [{ itemId: o.rice, quantity: '3' }], {
      purpose: 'split',
      date: '2026-03-04',
    });
    expect(split.lines[0]?.value).toBe(-900n);
    expect(await gl(o, '5700')).toBe(600n + 450n);
    expect(await gl(o, '5400')).toBe(450n);
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '5.000000', value: 1500n });
    await reconciled(o);
  });
});

describe('inventory: returns, reversals and approvals', () => {
  it('returns at the issued value and reverses without editing', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    await receive(o, [{ itemId: o.rice, quantity: '3', unitCost: '1' }]);
    await receive(o, [{ itemId: o.rice, quantity: '3', unitCost: '2' }], '2026-03-02');
    const out = await issue(o, [{ itemId: o.rice, quantity: '4' }], { date: '2026-03-03' });
    expect(out.lines[0]?.value).toBe(-600n);
    // Raise the average so the return's value differs from the current average.
    await receive(o, [{ itemId: o.rice, quantity: '2', unitCost: '10' }], '2026-03-04');
    const ret = await api.createMovement(
      {
        kind: 'return',
        returnedMovementId: out.id,
        locationId: o.main,
        postingDate: '2026-03-05',
        lines: [{ itemId: o.rice, quantity: '1' }],
      },
      o.ctx,
    );
    const posted = await api.postMovement({ movementId: ret.id }, o.ctx);
    expect(posted.lines[0]?.value).toBe(150n);
    expect(await gl(o, '5400')).toBe(600n - 150n);
    const tooMany = await api.createMovement(
      {
        kind: 'return',
        returnedMovementId: out.id,
        locationId: o.main,
        postingDate: '2026-03-05',
        lines: [{ itemId: o.rice, quantity: '4' }],
      },
      o.ctx,
    );
    await expect(api.postMovement({ movementId: tooMany.id }, o.ctx)).rejects.toMatchObject({
      code: 'INVENTORY_INVALID',
      params: { reason: 'return_exceeds_issue' },
    });

    // Reverse the return, then the last receipt.
    const before = await onHand(o, o.rice);
    const rev = await api.reverseMovement({ movementId: ret.id, postingDate: '2026-03-06' }, o.ctx);
    expect(rev.reversalOfId).toBe(ret.id);
    expect(rev.direction).toBe('out');
    expect(rev.lines[0]?.value).toBe(-150n);
    expect((await api.getMovement({ movementId: ret.id }, o.ctx)).status).toBe('reversed');
    const again = await api.reverseMovement({ movementId: ret.id }, o.ctx);
    expect(again.id).toBe(rev.id);
    expect(await gl(o, '5400')).toBe(600n);
    expect((await onHand(o, o.rice)).value).toBe(before.value - 150n);
    await expect(api.reverseMovement({ movementId: out.id }, o.ctx)).rejects.toMatchObject({
      code: 'INVENTORY_INVALID',
      params: { reason: 'issue_has_returns' },
    });
    await reconciled(o);

    // A posted movement is a fact: the database refuses an edit.
    await expect(
      t.db.execute(
        sql`UPDATE cb_inventory.movement SET description = 'edited' WHERE id = ${out.id}`,
      ),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
    await expect(
      t.db.execute(
        sql`UPDATE cb_inventory.movement_line SET quantity = 1 WHERE movement_id = ${out.id}`,
      ),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
    // And the item is now referenced.
    await expect(t.core.api.item.deleteItem({ itemId: o.rice }, o.ctx)).rejects.toMatchObject({
      code: 'ITEM_REFERENCED',
    });
  });

  it('reverses a receipt at its received value, and refuses once that stock is gone', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    const first = await receive(o, [{ itemId: o.rice, quantity: '4', unitCost: '1' }]);
    const second = await receive(o, [{ itemId: o.rice, quantity: '4', unitCost: '3' }]);
    const rev = await api.reverseMovement(
      { movementId: second.id, postingDate: '2026-03-02' },
      o.ctx,
    );
    expect(rev.number).toMatch(/^GRN-FY26-/);
    expect(rev.lines[0]?.value).toBe(-1200n);
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '4.000000', value: 400n });
    expect(await gl(o, '2150')).toBe(-400n);
    await issue(o, [{ itemId: o.rice, quantity: '3' }], { date: '2026-03-03' });
    await expect(
      api.reverseMovement({ movementId: first.id, postingDate: '2026-03-04' }, o.ctx),
    ).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    await expect(
      api.reverseMovement({ movementId: rev.id, postingDate: '2026-03-04' }, o.ctx),
    ).rejects.toMatchObject({ code: 'INVENTORY_INVALID', params: { reason: 'reverse_reversal' } });
    await reconciled(o);
  });

  it('holds a movement for approval and posts it on resume', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    await receive(o, [{ itemId: o.rice, quantity: '1000', unitCost: '20' }]);
    const big = await issue(o, [{ itemId: o.rice, quantity: '600' }]);
    expect(big.status).toBe('submitted');
    expect(big.holdReason).toBe('large');
    expect(big.number).toMatch(/^ISS-/);
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '1000.000000' });
    const rejected = await api.resumeMovement(
      { movementId: big.id, outcome: 'rejected', reason: 'too much' },
      o.ctx,
    );
    expect(rejected.status).toBe('draft');
    const resubmitted = await api.postMovement({ movementId: big.id }, o.ctx);
    expect(resubmitted.status).toBe('submitted');
    expect(resubmitted.number).toBe(big.number);
    const approved = await api.resumeMovement({ movementId: big.id, outcome: 'approved' }, o.ctx);
    expect(approved.status).toBe('posted');
    expect(approved.lines[0]?.value).toBe(-1_200_000n);
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '400.000000', value: 800_000n });
    await reconciled(o);
  });
});

describe('inventory: valuation method', () => {
  it('locks the method while the item has stock', async () => {
    const o = await newOrg();
    await receive(o, [{ itemId: o.rice, quantity: '2', unitCost: '1' }]);
    const rice = await t.core.api.item.getItem({ itemId: o.rice }, o.ctx);
    await expect(
      t.core.api.item.updateItem(
        { itemId: o.rice, version: rice.version, valuationMethod: 'fifo' },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'INVENTORY_VALUATION_LOCKED' });
    await expect(
      t.core.api.item.setDefaultValuationMethod({ valuationMethod: 'fifo' }, o.ctx),
    ).rejects.toMatchObject({ code: 'INVENTORY_VALUATION_LOCKED' });
    // Once the stock is gone the method may change, and later movements use it.
    await issue(o, [{ itemId: o.rice, quantity: '2' }]);
    await t.core.api.item.updateItem(
      { itemId: o.rice, version: rice.version, valuationMethod: 'fifo' },
      o.ctx,
    );
    await receive(o, [{ itemId: o.rice, quantity: '1', unitCost: '1' }], '2026-03-11');
    await receive(o, [{ itemId: o.rice, quantity: '1', unitCost: '3' }], '2026-03-11');
    expect(
      (await issue(o, [{ itemId: o.rice, quantity: '1' }], { date: '2026-03-12' })).lines[0]?.value,
    ).toBe(-100n);
    await reconciled(o);
  });
});

describe('inventory: FIFO', () => {
  it('issues the oldest layers first, and the layers sum to the location balance', async () => {
    const o = await newOrg();
    const oil = await fifoItem(o, 'Oil');
    await receive(o, [{ itemId: oil, quantity: '10', unitCost: '1' }]);
    await receive(o, [{ itemId: oil, quantity: '10', unitCost: '2' }], '2026-03-02');
    expect(await layers(o, oil)).toMatchObject({ count: 2, value: 3000n, units: 20_000_000n });
    const out = await issue(o, [{ itemId: oil, quantity: '15' }]);
    // 10 × 1.00 + 5 × 2.00
    expect(out.lines[0]?.value).toBe(-2000n);
    expect(await onHand(o, oil)).toMatchObject({ quantity: '5.000000', value: 1000n });
    expect(await layers(o, oil)).toMatchObject({ count: 1, value: 1000n, units: 5_000_000n });

    // A revaluation moves the open layers with it.
    const rev = await t.core.api.inventory.revalue(
      {
        locationId: o.main,
        postingDate: '2026-03-11',
        offsetAccount: { code: '5500' },
        lines: [{ itemId: oil, value: 1500n }],
      },
      o.ctx,
    );
    expect(rev.kind).toBe('revaluation');
    expect(rev.number).toMatch(/^REV-FY26-/);
    expect(rev.lines[0]?.value).toBe(500n);
    expect(await layers(o, oil)).toMatchObject({ value: 1500n });
    expect(await gl(o, '5500')).toBe(-500n);
    expect(
      (await issue(o, [{ itemId: oil, quantity: '5' }], { date: '2026-03-12' })).lines[0]?.value,
    ).toBe(-1500n);
    expect(await layers(o, oil)).toMatchObject({ count: 0, value: 0n });
    await reconciled(o);
  });

  it('reverses an issue back into the layers it took from', async () => {
    const o = await newOrg();
    const oil = await fifoItem(o, 'Oil');
    await receive(o, [{ itemId: oil, quantity: '4', unitCost: '1' }]);
    await receive(o, [{ itemId: oil, quantity: '4', unitCost: '3' }], '2026-03-02');
    const out = await issue(o, [{ itemId: oil, quantity: '6' }], { date: '2026-03-03' });
    expect(out.lines[0]?.value).toBe(-1000n);
    const rev = await t.core.api.inventory.reverseMovement(
      { movementId: out.id, postingDate: '2026-03-04' },
      o.ctx,
    );
    expect(rev.lines[0]?.value).toBe(1000n);
    expect(await layers(o, oil)).toMatchObject({ count: 2, value: 1600n });
    // The oldest layer is whole again, so it goes first.
    expect(
      (await issue(o, [{ itemId: oil, quantity: '5' }], { date: '2026-03-05' })).lines[0]?.value,
    ).toBe(-700n);
    await reconciled(o);
  });
});

describe('inventory: opening stock', () => {
  it('imports once per batch, with one journal against opening balance equity', async () => {
    const o = await newOrg();
    const batch = {
      batchRef: 'OB-2026',
      date: '2026-01-01',
      lines: [
        { locationId: o.main, itemId: o.rice, quantity: '10', unitCost: '2' },
        { locationId: o.south, itemId: o.flour, quantity: '4', value: 1000n },
      ],
    };
    const first = await t.core.api.inventory.importOpeningStock(batch, o.ctx);
    expect(first.movementIds).toHaveLength(2);
    expect(first.postedEntryId).not.toBeNull();
    expect(await gl(o, '1300')).toBe(3000n);
    expect(await gl(o, '3100')).toBe(-3000n);
    expect(await onHand(o, o.flour, o.south)).toMatchObject({ quantity: '4.000000', value: 1000n });
    const again = await t.core.api.inventory.importOpeningStock(batch, o.ctx);
    expect(again).toEqual(first);
    await expect(
      t.core.api.inventory.importOpeningStock(
        {
          ...batch,
          lines: [{ locationId: o.main, itemId: o.rice, quantity: '11', unitCost: '2' }],
        },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await gl(o, '3100')).toBe(-3000n);
    await reconciled(o);
  });
});

describe('inventory: transfers', () => {
  it('moves stock through transit when the accounts differ, and writes off what never arrives', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    await api.setStockAccount(
      { appliesTo: 'location', appliesToId: o.south, accountId: o.acct['1320'] ?? '' },
      o.ctx,
    );
    await api.upsertReason(
      { code: 'lost', name: 'Lost in transit', direction: 'out', account: { code: '5800' } },
      o.ctx,
    );
    await receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '2' }]);
    const draft = await api.createTransfer(
      {
        fromLocationId: o.main,
        toLocationId: o.south,
        postingDate: '2026-03-05',
        lines: [{ itemId: o.rice, quantity: '6' }],
      },
      o.ctx,
    );
    expect(draft.status).toBe('draft');
    const sent = await api.dispatchTransfer({ transferId: draft.id }, o.ctx);
    expect(sent.status).toBe('dispatched');
    expect(sent.number).toMatch(/^TRF-FY26-/);
    expect(sent.lines[0]).toMatchObject({ dispatchedValue: 1200n, usesTransit: true });
    expect(await gl(o, '1300')).toBe(800n);
    expect(await gl(o, '1350')).toBe(1200n);
    await reconciled(o);

    const part = await api.receiveTransfer(
      { transferId: draft.id, postingDate: '2026-03-06', lines: [{ lineNo: 1, quantity: '4' }] },
      o.ctx,
    );
    expect(part.status).toBe('partiallyReceived');
    expect(part.lines[0]).toMatchObject({ receivedQuantity: '4.000000', receivedValue: 800n });
    expect(await onHand(o, o.rice, o.south)).toMatchObject({ quantity: '4.000000', value: 800n });
    expect(await gl(o, '1320')).toBe(800n);
    expect(await gl(o, '1350')).toBe(400n);
    await expect(
      api.receiveTransfer(
        { transferId: draft.id, postingDate: '2026-03-06', lines: [{ lineNo: 1, quantity: '3' }] },
        o.ctx,
      ),
    ).rejects.toMatchObject({ code: 'INVENTORY_INVALID' });

    const closed = await api.closeTransfer(
      { transferId: draft.id, reasonCode: 'lost', postingDate: '2026-03-07' },
      o.ctx,
    );
    expect(closed.status).toBe('closed');
    expect(closed.lines[0]?.writtenOffValue).toBe(400n);
    expect(await gl(o, '1350')).toBe(0n);
    expect(await gl(o, '5800')).toBe(400n);
    await reconciled(o);
  });

  it('skips transit in the GL when both locations share a stock account', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    const oil = await fifoItem(o, 'Oil');
    await receive(o, [{ itemId: oil, quantity: '2', unitCost: '1' }]);
    await receive(o, [{ itemId: oil, quantity: '2', unitCost: '3' }], '2026-03-02');
    const tr = await api.createTransfer(
      {
        fromLocationId: o.main,
        toLocationId: o.south,
        postingDate: '2026-03-05',
        lines: [{ itemId: oil, quantity: '3' }],
      },
      o.ctx,
    );
    const sent = await api.dispatchTransfer({ transferId: tr.id }, o.ctx);
    // 2 × 1.00 + 1 × 3.00
    expect(sent.lines[0]).toMatchObject({ dispatchedValue: 500n, usesTransit: false });
    expect(await gl(o, '1350')).toBe(0n);
    const got = await api.receiveTransfer({ transferId: tr.id, postingDate: '2026-03-05' }, o.ctx);
    expect(got.status).toBe('received');
    expect(await onHand(o, oil, o.south)).toMatchObject({ quantity: '3.000000', value: 500n });
    expect(await layers(o, oil, o.south)).toMatchObject({ value: 500n });
    expect(await gl(o, '1300')).toBe(800n);
    const used = await issue(o, [{ itemId: oil, quantity: '3' }], {
      date: '2026-03-06',
      locationId: o.south,
    });
    expect(used.lines[0]?.value).toBe(-500n);
    await reconciled(o);
  });
});

describe('inventory: reservations', () => {
  it('keeps reserved stock from other issues until fulfilled or released', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    await receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '1' }]);
    const r = await api.reserve(
      { locationId: o.main, itemId: o.rice, quantity: '7', source: { type: 'test', id: 'job-1' } },
      o.ctx,
    );
    expect(r).toMatchObject({ status: 'active', remaining: '7.000000' });
    expect(await onHand(o, o.rice)).toMatchObject({
      quantity: '10.000000',
      reserved: '7.000000',
      available: '3.000000',
    });
    await expect(issue(o, [{ itemId: o.rice, quantity: '4' }])).rejects.toMatchObject({
      code: 'INVENTORY_INSUFFICIENT_STOCK',
    });
    await issue(o, [{ itemId: o.rice, quantity: '3' }]);
    const used = await issue(o, [{ itemId: o.rice, quantity: '5', reservationId: r.id }]);
    expect(used.lines[0]?.reservationId).toBe(r.id);
    expect(await api.getReservation({ reservationId: r.id }, o.ctx)).toMatchObject({
      status: 'active',
      remaining: '2.000000',
    });
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '2.000000', available: '0.000000' });
    const released = await api.releaseReservation({ reservationId: r.id }, o.ctx);
    expect(released.status).toBe('released');
    expect(await onHand(o, o.rice)).toMatchObject({ reserved: '0.000000', available: '2.000000' });
    await expect(
      api.reserve({ locationId: o.main, itemId: o.rice, quantity: '3' }, o.ctx),
    ).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    await reconciled(o);
  });
});

describe('inventory: counts', () => {
  it('posts the difference at posting as one adjustment in and one out', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    await api.upsertReason({ code: 'count', name: 'Stock count', direction: 'both' }, o.ctx);
    await api.upsertReason({ code: 'theft', name: 'Theft', direction: 'out' }, o.ctx);
    await receive(o, [
      { itemId: o.rice, quantity: '10', unitCost: '2' },
      { itemId: o.flour, quantity: '5', unitCost: '1' },
    ]);
    await expect(
      api.startCount({ locationId: o.main, postingDate: '2026-03-15', reasonCode: 'theft' }, o.ctx),
    ).rejects.toMatchObject({ code: 'INVENTORY_INVALID' });
    const c = await api.startCount(
      { locationId: o.main, postingDate: '2026-03-15', reasonCode: 'count' },
      o.ctx,
    );
    expect(c.lines.map((l) => l.itemId).sort()).toEqual([o.rice, o.flour].sort());
    await expect(api.submitCount({ stockCountId: c.id }, o.ctx)).rejects.toMatchObject({
      code: 'INVENTORY_INVALID',
      params: { reason: 'uncounted_lines' },
    });
    await api.recordCount(
      {
        stockCountId: c.id,
        lines: [
          { itemId: o.rice, countedQuantity: '8' },
          { itemId: o.flour, countedQuantity: '6', unitCost: '1.5' },
        ],
      },
      o.ctx,
    );
    const posted = await api.submitCount({ stockCountId: c.id }, o.ctx);
    expect(posted.status).toBe('posted');
    expect(posted.number).toMatch(/^CNT-FY26-/);
    expect(posted.gainMovementId).not.toBeNull();
    expect(posted.lossMovementId).not.toBeNull();
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '8.000000', value: 1600n });
    expect(await onHand(o, o.flour)).toMatchObject({ quantity: '6.000000', value: 650n });
    expect(await gl(o, '5500')).toBe(400n - 150n);
    await reconciled(o);
  });

  it('holds a large count for approval', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    await api.upsertReason({ code: 'count', name: 'Stock count', direction: 'both' }, o.ctx);
    await receive(o, [{ itemId: o.rice, quantity: '1000', unitCost: '20' }]);
    const c = await api.startCount(
      { locationId: o.main, postingDate: '2026-03-15', reasonCode: 'count', itemIds: [o.rice] },
      o.ctx,
    );
    await api.recordCount(
      { stockCountId: c.id, lines: [{ itemId: o.rice, countedQuantity: '400' }] },
      o.ctx,
    );
    const held = await api.submitCount({ stockCountId: c.id }, o.ctx);
    expect(held).toMatchObject({ status: 'submitted', holdReason: 'large' });
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '1000.000000' });
    const approved = await api.resumeCount({ stockCountId: c.id, outcome: 'approved' }, o.ctx);
    expect(approved.status).toBe('posted');
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '400.000000', value: 800_000n });
    await reconciled(o);
  });
});

describe('inventory: held counts', () => {
  interface Counted {
    itemId: string;
    countedQuantity: string;
    unitCost?: string;
  }

  async function countOrg() {
    const o = await newOrg();
    await t.core.api.inventory.upsertReason(
      { code: 'count', name: 'Stock count', direction: 'both' },
      o.ctx,
    );
    return o;
  }

  /** 1,100 rice at 20.00, so a count of 400 removes 700 and is held. */
  async function riceOrg() {
    const o = await countOrg();
    await receive(o, [{ itemId: o.rice, quantity: '1100', unitCost: '20' }]);
    return o;
  }

  /** Starts and records a count dated 15 March; returns its id. */
  async function count(o: Org, lines: Counted[], locationId = o.main) {
    const c = await t.core.api.inventory.startCount(
      {
        locationId,
        postingDate: '2026-03-15',
        reasonCode: 'count',
        itemIds: lines.map((l) => l.itemId),
      },
      o.ctx,
    );
    await t.core.api.inventory.recordCount({ stockCountId: c.id, lines }, o.ctx);
    return c.id;
  }

  const submit = (o: Org, stockCountId: string) =>
    t.core.api.inventory.submitCount({ stockCountId }, o.ctx);
  const approve = (o: Org, stockCountId: string) =>
    t.core.api.inventory.resumeCount({ stockCountId, outcome: 'approved' }, o.ctx);
  const reject = (o: Org, stockCountId: string) =>
    t.core.api.inventory.resumeCount({ stockCountId, outcome: 'rejected' }, o.ctx);
  const read = (o: Org, stockCountId: string) =>
    t.core.api.inventory.getCount({ stockCountId }, o.ctx);
  const rice400 = (o: Org) => [{ itemId: o.rice, countedQuantity: '400' }];

  it('applies the difference found at submission after an issue', async () => {
    const o = await riceOrg();
    const id = await count(o, rice400(o));
    const held = await submit(o, id);
    expect(held).toMatchObject({ status: 'submitted', holdReason: 'large' });
    expect(held.lines[0]?.difference).toBe('-700.000000');
    expect((await read(o, id)).lines[0]?.difference).toBe('-700.000000');
    const listed = await t.core.api.inventory.listCounts({ status: 'submitted' }, o.ctx);
    expect(listed[0]?.lines[0]?.difference).toBe('-700.000000');
    await issue(o, [{ itemId: o.rice, quantity: '10' }], { date: '2026-03-15' });
    expect((await approve(o, id)).status).toBe('posted');
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '390.000000', value: 780_000n });
    await reconciled(o);
  });

  it('applies the difference found at submission after a receipt', async () => {
    const o = await riceOrg();
    const id = await count(o, rice400(o));
    await submit(o, id);
    await receive(o, [{ itemId: o.rice, quantity: '50', unitCost: '20' }], '2026-03-15');
    await approve(o, id);
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '450.000000', value: 900_000n });
    await reconciled(o);
  });

  it('stays submitted when less stock is left than the count removes', async () => {
    const o = await riceOrg();
    const id = await count(o, rice400(o));
    await submit(o, id);
    await issue(o, [{ itemId: o.rice, quantity: '500' }], { date: '2026-03-15' });
    await expect(approve(o, id)).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    expect((await read(o, id)).status).toBe('submitted');
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '600.000000' });
  });

  it('measures at approval a count held with no stored difference', async () => {
    const o = await riceOrg();
    const id = await count(o, rice400(o));
    await submit(o, id);
    // As an earlier version left it.
    await t.db.execute(
      sql`UPDATE cb_inventory.stock_count_line SET quantity_difference = NULL WHERE stock_count_id = ${id}`,
    );
    await issue(o, [{ itemId: o.rice, quantity: '10' }], { date: '2026-03-15' });
    const posted = await approve(o, id);
    expect(posted.lines[0]?.difference).toBe('-690.000000');
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '400.000000' });
  });

  it('asks for a recount after a rejection', async () => {
    const o = await riceOrg();
    const id = await count(o, rice400(o));
    await submit(o, id);
    const rejected = await reject(o, id);
    expect(rejected.status).toBe('draft');
    expect(rejected.lines[0]).toMatchObject({ countedQuantity: null, difference: null });
    expect((await read(o, id)).lines[0]).toMatchObject({
      countedQuantity: null,
      difference: null,
    });
    await expect(submit(o, id)).rejects.toMatchObject({
      code: 'INVENTORY_INVALID',
      params: { reason: 'uncounted_lines' },
    });
    await issue(o, [{ itemId: o.rice, quantity: '10' }], { date: '2026-03-15' });
    await t.core.api.inventory.recordCount(
      { stockCountId: id, lines: [{ itemId: o.rice, countedQuantity: '390' }] },
      o.ctx,
    );
    expect((await submit(o, id)).lines[0]?.difference).toBe('-700.000000');
    await approve(o, id);
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '390.000000' });
    await reconciled(o);
  });

  it('values found stock at its unit cost for the approval check', async () => {
    const o = await countOrg();
    // Nothing on hand: 100 × 200.00 is over the limit.
    const none = await count(o, [{ itemId: o.flour, countedQuantity: '100', unitCost: '200' }]);
    expect(await submit(o, none)).toMatchObject({ status: 'submitted', holdReason: 'large' });
    // One on hand at 1.00, but the found one is worth 20,000.00.
    await receive(o, [{ itemId: o.rice, quantity: '1', unitCost: '1' }]);
    const some = await count(o, [{ itemId: o.rice, countedQuantity: '2', unitCost: '20000' }]);
    expect(await submit(o, some)).toMatchObject({ status: 'submitted', holdReason: 'large' });
  });

  it('posts on the date of a later movement', async () => {
    const o = await riceOrg();
    const id = await count(o, rice400(o));
    await submit(o, id);
    await issue(o, [{ itemId: o.rice, quantity: '10' }], { date: '2026-03-16' });
    const posted = await approve(o, id);
    expect(posted.postingDate).toBe('2026-03-15');
    const loss = await t.core.api.inventory.getMovement(
      { movementId: posted.lossMovementId ?? '' },
      o.ctx,
    );
    expect(loss).toMatchObject({ postingDate: '2026-03-16', backdated: false });
    const movements = await t.core.api.inventory.listMovements({ locationId: o.main }, o.ctx);
    expect(movements.filter((m) => m.kind === 'revaluation')).toHaveLength(0);
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '390.000000' });
    await reconciled(o);
  });

  it('holds back a later-dated issue until the whole count has posted', async () => {
    const o = await riceOrg();
    // A gain posts before the loss, so the loss's item is free unless the count locks it first.
    const id = await count(o, [
      ...rice400(o),
      { itemId: o.flour, countedQuantity: '5', unitCost: '1' },
    ]);
    await submit(o, id);
    await t.db.execute(
      sql.raw(`CREATE FUNCTION slow_count_gain() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$`),
    );
    await t.db.execute(
      sql.raw(`CREATE TRIGGER slow_count_gain AFTER INSERT ON cb_inventory.movement FOR EACH ROW
        WHEN (NEW.source_type = 'inventory.count' AND NEW.direction = 'in')
        EXECUTE FUNCTION slow_count_gain()`),
    );
    try {
      const approval = approve(o, id);
      await new Promise((done) => setTimeout(done, 300));
      const later = issue(o, [{ itemId: o.rice, quantity: '10' }], { date: '2026-03-16' });
      const results = await Promise.allSettled([approval, later]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    } finally {
      await t.db.execute(sql.raw('DROP FUNCTION slow_count_gain() CASCADE'));
    }
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '390.000000' });
    await reconciled(o);
  });

  it('still refuses a backdated count that posts on submission', async () => {
    const o = await countOrg();
    await receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '1' }], '2026-03-20');
    const id = await count(o, [{ itemId: o.rice, countedQuantity: '9' }]);
    await expect(submit(o, id)).rejects.toMatchObject({ code: 'STOCK_BACKDATED' });
  });

  it('allows one pending count per item and location', async () => {
    const o = await riceOrg();
    await receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '1' }], '2026-03-01', o.south);
    await receive(o, [{ itemId: o.flour, quantity: '10', unitCost: '1' }]);
    const first = await count(o, rice400(o));
    await submit(o, first);
    // It would post at once, and is refused all the same.
    const second = await count(o, [{ itemId: o.rice, countedQuantity: '1099' }]);
    await expect(submit(o, second)).rejects.toMatchObject({
      code: 'INVENTORY_COUNT_PENDING',
      params: { itemId: o.rice, stockCountId: first },
    });
    expect(await read(o, second)).toMatchObject({ status: 'draft', number: null });
    const elsewhere = await count(o, [{ itemId: o.rice, countedQuantity: '9' }], o.south);
    expect((await submit(o, elsewhere)).status).toBe('posted');
    const other = await count(o, [{ itemId: o.flour, countedQuantity: '9' }]);
    expect((await submit(o, other)).status).toBe('posted');
    await reject(o, first);
    expect((await submit(o, second)).status).toBe('posted');
  });

  it('frees the items of a cancelled count', async () => {
    const o = await riceOrg();
    const first = await count(o, rice400(o));
    await submit(o, first);
    await t.core.api.inventory.cancelCount({ stockCountId: first }, o.ctx);
    const second = await count(o, rice400(o));
    expect((await submit(o, second)).status).toBe('submitted');
  });

  it('holds only one of two counts submitted at once', async () => {
    const o = await riceOrg();
    const ids = [await count(o, rice400(o)), await count(o, rice400(o))];
    const results = await Promise.allSettled(ids.map((id) => submit(o, id)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected');
    expect(failed?.reason).toMatchObject({ code: 'INVENTORY_COUNT_PENDING' });
  });
});

describe('inventory: backdating', () => {
  async function corrections(movementId: string): Promise<bigint[]> {
    const rows = await t.db.execute<{ delta: string }>(
      sql`SELECT value_change AS delta FROM cb_inventory.backdated_cost_adjustment WHERE movement_id = ${movementId} ORDER BY created_at`,
    );
    return rows.rows.map((r) => BigInt(r.delta));
  }

  it('revalues later moving-average issues when a manager backdates a receipt', async () => {
    const o = await newOrg();
    await receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '1' }]);
    const out = await issue(o, [{ itemId: o.rice, quantity: '5' }], { date: '2026-03-10' });
    expect(out.lines[0]?.value).toBe(-500n);
    await expect(
      receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '4' }], '2026-03-05'),
    ).rejects.toMatchObject({ code: 'STOCK_BACKDATED' });
    const late = await receive(
      o,
      [{ itemId: o.rice, quantity: '10', unitCost: '4' }],
      '2026-03-05',
      o.main,
      o.manager,
    );
    expect(late.backdated).toBe(true);
    // Replayed: 20 units for 50.00 on 5 March, so the issue was 12.50, not 5.00.
    // More cost out is positive.
    expect(await corrections(out.id)).toEqual([750n]);
    expect(await onHand(o, o.rice)).toMatchObject({ quantity: '15.000000', value: 3750n });
    expect(await gl(o, '5400')).toBe(1250n);
    expect(await gl(o, '1300')).toBe(3750n);
    const revs = (await t.core.api.inventory.listMovements({ locationId: o.main }, o.ctx)).filter(
      (m) => m.kind === 'revaluation',
    );
    expect(revs).toHaveLength(1);
    expect(revs[0]?.source?.type).toBe('inventory.backdate');
    await reconciled(o);
  });

  it('replays FIFO layers and moves each issue counter by its own correction', async () => {
    const o = await newOrg();
    const oil = await fifoItem(o, 'Oil');
    await receive(o, [{ itemId: oil, quantity: '5', unitCost: '1' }]);
    await receive(o, [{ itemId: oil, quantity: '5', unitCost: '3' }], '2026-03-05');
    const out = await issue(o, [{ itemId: oil, quantity: '5' }], { date: '2026-03-10' });
    expect(out.lines[0]?.value).toBe(-500n);
    // Posted today it takes from the 3.00 layer; replayed on 3 March it takes from the 1.00 one.
    const late = await issue(o, [{ itemId: oil, quantity: '3' }], {
      date: '2026-03-03',
      purpose: 'sale',
      ctx: o.manager,
    });
    expect(late.lines[0]?.value).toBe(-900n);
    expect(await corrections(late.id)).toEqual([-600n]);
    expect(await corrections(out.id)).toEqual([600n]);
    expect(await onHand(o, oil)).toMatchObject({ quantity: '2.000000', value: 600n });
    expect(await layers(o, oil)).toMatchObject({ count: 1, value: 600n });
    expect(await gl(o, '5700')).toBe(300n);
    expect(await gl(o, '5400')).toBe(1100n);
    await reconciled(o);
  });
});

describe('inventory: reports', () => {
  it('reports history, valuation, ageing and consumption', async () => {
    const o = await newOrg();
    const api = t.core.api.inventory;
    await receive(o, [{ itemId: o.rice, quantity: '10', unitCost: '1' }]);
    await issue(o, [{ itemId: o.rice, quantity: '4' }]);
    const history = await api.movementHistory({ locationId: o.main, itemId: o.rice }, o.ctx);
    expect(history.map((h) => [h.quantity, h.runningQuantity, h.runningValue])).toEqual([
      ['10.000000', '10.000000', 1000n],
      ['-4.000000', '6.000000', 600n],
    ]);
    const val = await api.valuation({}, o.ctx);
    expect(val.total).toBe(600n);
    expect(val.accounts).toEqual([
      { accountId: o.acct['1300'], stockBook: 600n, gl: 600n, difference: 0n },
    ]);
    const ageing = await api.ageing({ locationId: o.main, asOf: '2026-03-31' }, o.ctx);
    expect(ageing[0]?.buckets[0]).toMatchObject({
      label: '0-30',
      quantity: '6.000000',
      value: 600n,
    });
    const used = await api.consumption(
      { from: '2026-03-01', to: '2026-03-31', dimension: 'site' },
      o.ctx,
    );
    expect(used).toEqual([
      {
        period: '2026-03',
        dimensionValue: 'north',
        items: [{ itemId: o.rice, quantity: '4.000000' }],
        value: 400n,
      },
    ]);
    // The whole subtree of a group location.
    expect(await api.onHand({ locationId: o.group }, o.ctx)).toHaveLength(1);
  });
});

describe('inventory: invariants (property-based)', () => {
  // Every step on one day, so none is backdated.
  const DAY = '2026-03-10';
  const stepArb = fc.oneof(
    fc.record({
      kind: fc.constant('receive' as const),
      qty: fc.integer({ min: 1, max: 20 }),
      cents: fc.integer({ min: 1, max: 999 }),
    }),
    fc.record({ kind: fc.constant('issue' as const), qty: fc.integer({ min: 1, max: 25 }) }),
  );

  it('FIFO matches a queue model; the layers and the GL always agree with the stock book', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 10 }), async (steps) => {
        const o = await newOrg();
        const oil = await fifoItem(o, 'Oil');
        const queue: { qty: number; cents: number }[] = [];
        for (const step of steps) {
          if (step.kind === 'receive') {
            await receive(
              o,
              [{ itemId: oil, quantity: String(step.qty), value: BigInt(step.qty * step.cents) }],
              DAY,
            );
            queue.push({ qty: step.qty, cents: step.cents });
            continue;
          }
          const have = queue.reduce((t, l) => t + l.qty, 0);
          if (step.qty > have) {
            await expect(
              issue(o, [{ itemId: oil, quantity: String(step.qty) }]),
            ).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
            continue;
          }
          let left = step.qty;
          let expected = 0;
          while (left > 0) {
            const head = queue[0];
            if (!head) break;
            const take = Math.min(left, head.qty);
            expected += take * head.cents;
            head.qty -= take;
            left -= take;
            if (head.qty === 0) queue.shift();
          }
          const out = await issue(o, [{ itemId: oil, quantity: String(step.qty) }]);
          expect(out.lines[0]?.value).toBe(-BigInt(expected));
        }
        const value = queue.reduce((t, l) => t + l.qty * l.cents, 0);
        expect((await onHand(o, oil)).value).toBe(BigInt(value));
        expect((await layers(o, oil)).value).toBe(BigInt(value));
        await reconciled(o);
      }),
      { numRuns: 12 },
    );
  });

  it('moving average conserves value: received = consumed + on hand, never negative', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 10 }), async (steps) => {
        const o = await newOrg();
        let units = 0;
        let received = 0n;
        for (const step of steps) {
          if (step.kind === 'receive') {
            const v = BigInt(step.qty * step.cents);
            await receive(o, [{ itemId: o.rice, quantity: String(step.qty), value: v }], DAY);
            units += step.qty;
            received += v;
          } else if (step.qty > units) {
            await expect(
              issue(o, [{ itemId: o.rice, quantity: String(step.qty) }]),
            ).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
          } else {
            await issue(o, [{ itemId: o.rice, quantity: String(step.qty) }]);
            units -= step.qty;
          }
          const now = await onHand(o, o.rice);
          expect(now.value >= 0n).toBe(true);
          if (units === 0) expect(now.value).toBe(0n);
        }
        expect((await gl(o, '5400')) + (await onHand(o, o.rice)).value).toBe(received);
        await reconciled(o);
      }),
      { numRuns: 12 },
    );
  });
});
