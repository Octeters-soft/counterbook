// SPDX-License-Identifier: MIT
/*
 * Reported benchmarks for the two busiest stock paths: a goods receipt that
 * writes the stock book and a GL journal, and a transfer through the in-transit account.
 * Numbers only. The release workflow enforces the ledger targets, not these.
 */
import { accounting, coaTemplatesPoint } from '@counterbook/accounting';
import type { ChartOfAccountsTemplate } from '@counterbook/accounting';
import { contribute, definePlugin } from '@counterbook/core';
import { item } from '@counterbook/item';
import { ledger } from '@counterbook/ledger';
import { party } from '@counterbook/party';
import { allowAllAuthorizer, createTestCore, testCallContext } from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { appendFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inventory } from '../src/index.js';

const SECONDS = Math.min(Number(process.env.COUNTERBOOK_BENCH_SECONDS ?? 15), 20);
const results: Record<string, unknown> = {};

const template: ChartOfAccountsTemplate = {
  id: 'inventory-bench',
  label: 'Inventory bench chart',
  accounts: [
    { key: 'assets', code: '1000', name: 'Assets', type: 'asset', isGroup: true },
    {
      key: 'stock',
      code: '1300',
      name: 'Stock',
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
  },
};

const plugins = [
  ledger({ autoRollup: false }),
  party(),
  accounting(),
  item(),
  inventory(),
  definePlugin({
    id: 'inventory-bench',
    version: '0.0.0',
    dependsOn: { inventory: '*', accounting: '*' },
    contributes: [contribute(coaTemplatesPoint, template)],
  }),
  allowAllAuthorizer(),
] as const;

let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins, poolSize: 8 });
});
afterAll(async () => {
  const report = JSON.stringify(results, null, 2);
  console.log(`INVENTORY BENCH ${report}`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    await appendFile(
      summary,
      `## Inventory benchmarks (report only)\n\n\`\`\`json\n${report}\n\`\`\`\n`,
    );
  }
  await t.close();
});

async function org() {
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
  const applied = await api.accounting.applyCoaTemplate({ templateId: 'inventory-bench' }, ctx);
  const acct: Record<string, string> = {};
  for (const a of applied.accounts) acct[a.code] = a.id;
  const kg = await api.item.createUnit({ code: 'kg', name: 'Kilogram' }, ctx);
  const rice = await api.item.createItem({ type: 'stock', name: 'Rice', stockUnitId: kg.id }, ctx);
  const main = await api.inventory.createLocation({ code: 'MAIN', name: 'Main store' }, ctx);
  const south = await api.inventory.createLocation({ code: 'SOUTH', name: 'South store' }, ctx);
  await api.inventory.setStockAccount(
    { appliesTo: 'location', appliesToId: south.id, accountId: acct['1320'] ?? '' },
    ctx,
  );
  return { ctx, rice: rice.id, main: main.id, south: south.id };
}

describe('inventory benchmarks', () => {
  it(`reports goods receipts that write stock and GL (${String(SECONDS)}s)`, async () => {
    const o = await org();
    const api = t.core.api.inventory;
    const deadline = Date.now() + SECONDS * 1000;
    const started = Date.now();
    let receipts = 0;
    while (Date.now() < deadline) {
      const mv = await api.createMovement(
        {
          kind: 'receipt',
          locationId: o.main,
          postingDate: '2026-03-01',
          offsetAccount: { code: '2150' },
          lines: [{ itemId: o.rice, quantity: '1', unitCost: '2.00' }],
        },
        o.ctx,
      );
      await api.postMovement({ movementId: mv.id }, o.ctx);
      receipts++;
    }
    const elapsed = (Date.now() - started) / 1000;
    results.goodsReceipt = {
      receipts,
      seconds: Number(elapsed.toFixed(1)),
      receiptsPerSecond: Math.round(receipts / elapsed),
    };
    expect(receipts).toBeGreaterThan(0);
  });

  it(`reports transfers through the in-transit account (${String(SECONDS)}s)`, async () => {
    const o = await org();
    const api = t.core.api.inventory;
    const seeded = await api.createMovement(
      {
        kind: 'receipt',
        locationId: o.main,
        postingDate: '2026-03-01',
        offsetAccount: { code: '2150' },
        lines: [{ itemId: o.rice, quantity: '100000', unitCost: '2.00' }],
      },
      o.ctx,
    );
    await api.postMovement({ movementId: seeded.id }, o.ctx);

    const prove = await api.createTransfer(
      {
        fromLocationId: o.main,
        toLocationId: o.south,
        postingDate: '2026-03-05',
        lines: [{ itemId: o.rice, quantity: '1' }],
      },
      o.ctx,
    );
    const sent = await api.dispatchTransfer({ transferId: prove.id }, o.ctx);
    expect(sent.lines[0]?.usesTransit).toBe(true);
    await api.receiveTransfer({ transferId: prove.id, postingDate: '2026-03-05' }, o.ctx);

    const deadline = Date.now() + SECONDS * 1000;
    const started = Date.now();
    let transfers = 0;
    while (Date.now() < deadline) {
      const draft = await api.createTransfer(
        {
          fromLocationId: o.main,
          toLocationId: o.south,
          postingDate: '2026-03-05',
          lines: [{ itemId: o.rice, quantity: '1' }],
        },
        o.ctx,
      );
      await api.dispatchTransfer({ transferId: draft.id }, o.ctx);
      await api.receiveTransfer({ transferId: draft.id, postingDate: '2026-03-05' }, o.ctx);
      transfers++;
    }
    const elapsed = (Date.now() - started) / 1000;
    results.transferThroughTransit = {
      transfers,
      seconds: Number(elapsed.toFixed(1)),
      transfersPerSecond: Math.round(transfers / elapsed),
    };
    expect(transfers).toBeGreaterThan(0);
  });
});
