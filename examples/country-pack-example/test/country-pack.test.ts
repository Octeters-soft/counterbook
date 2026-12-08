// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallContext, ServiceContext } from 'counterbook';
import type { TaxParty, TaxRequest, WithholdingRequest } from 'counterbook/accounting';
import { accounting } from 'counterbook/accounting';
import { budget } from 'counterbook/budget';
import { inventory } from 'counterbook/inventory';
import { item } from 'counterbook/item';
import { ledger } from 'counterbook/ledger';
import { party } from 'counterbook/party';
import { procurement } from 'counterbook/procurement';
import { dummyCore } from '@counterbook-examples/dummy-core';
import { eventsAgency } from '@counterbook-examples/industry-plugin-example';
import { allowAllAuthorizer, createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
import {
  EXAMPLESTAN_QUOTE_HOLD,
  examplestanChart,
  examplestanPack,
  examplestanSalesTax,
  examplestanTaxNumberProblem,
  examplestanWithholding,
  parseExamplestanStatement,
} from '../src/index.js';

// The pack's own suite: pure functions first, then the pack inside a small core.
const ctx = {} as ServiceContext;

function taxParty(tin: boolean): TaxParty {
  return {
    id: 'p1',
    kind: 'organization',
    roles: ['supplier'],
    taxIdentifiers: tin ? [{ type: 'examplestan-tin', value: '123456784' }] : [],
  };
}

function taxRequest(over: Partial<TaxRequest>): TaxRequest {
  return {
    side: 'sales',
    kind: 'salesInvoice',
    documentDate: '2026-03-01',
    postingDate: '2026-03-01',
    currency: 'USD',
    precision: 2,
    party: taxParty(true),
    pricesIncludeTax: false,
    lines: [],
    ...over,
  };
}

describe('Examplestan rules', () => {
  it('checks the TIN format and its weighted checksum', () => {
    expect(examplestanTaxNumberProblem('123456784')).toBeUndefined();
    expect(examplestanTaxNumberProblem('987654326')).toBeUndefined();
    expect(examplestanTaxNumberProblem('123456785')).toBe('examplestan.tax_number_checksum');
    expect(examplestanTaxNumberProblem('12345')).toBe('examplestan.tax_number_format');
  });

  it('rounds sales tax half up to 5 minor units, exclusive and inclusive', async () => {
    const lines = [
      { lineId: 'a', amount: 10_010n, taxCategory: 'standard', dimensions: {} },
      { lineId: 'b', amount: 1_050n, taxCategory: 'reduced', dimensions: {} },
      { lineId: 'c', amount: 999n, dimensions: {} },
    ];
    const exclusive = await examplestanSalesTax.calculate(ctx, taxRequest({ lines }));
    expect(exclusive.lines.map((l) => l.taxes.map((x) => [x.rate, x.base, x.amount]))).toEqual([
      [['12', 10_010n, 1_200n]],
      [['5', 1_050n, 55n]],
      [],
    ]);
    const inclusive = await examplestanSalesTax.calculate(
      ctx,
      taxRequest({
        pricesIncludeTax: true,
        lines: [{ lineId: 'a', amount: 11_210n, taxCategory: 'standard', dimensions: {} }],
      }),
    );
    expect(inclusive.lines[0]?.taxes[0]).toMatchObject({
      base: 10_010n,
      amount: 1_200n,
      inclusive: true,
    });
  });

  it('recovers input tax only from a supplier with a TIN', async () => {
    const line = { lineId: 'a', amount: 1_000n, taxCategory: 'standard', dimensions: {} };
    for (const [tin, recoverable] of [
      [true, true],
      [false, false],
    ] as const) {
      const out = await examplestanSalesTax.calculate(
        ctx,
        taxRequest({ side: 'purchase', party: taxParty(tin), lines: [line] }),
      );
      expect(out.lines[0]?.taxes[0]?.recoverable).toBe(recoverable);
    }
  });

  it('withholds 5 % of net with a TIN and 10 % without, on supplier payments only', async () => {
    const request = (tin: boolean, stage: 'document' | 'payment'): WithholdingRequest => ({
      stage,
      side: 'purchase',
      kind: 'payment',
      postingDate: '2026-03-01',
      currency: 'USD',
      precision: 2,
      party: taxParty(tin),
      allocations: [
        {
          documentId: 'bill-1',
          kind: 'purchaseBill',
          documentDate: '2026-02-01',
          net: 10_000n,
          tax: 1_200n,
          gross: 11_200n,
          amount: 11_200n,
        },
      ],
    });
    const withTin = await examplestanWithholding.calculate(ctx, request(true, 'payment'));
    expect(withTin.lines).toEqual([
      expect.objectContaining({ rate: '5', base: 10_000n, amount: 500n, documentId: 'bill-1' }),
    ]);
    const without = await examplestanWithholding.calculate(ctx, request(false, 'payment'));
    expect(without.lines[0]).toMatchObject({ rate: '10', amount: 1_000n });
    expect((await examplestanWithholding.calculate(ctx, request(true, 'document'))).lines).toEqual(
      [],
    );
  });

  it('parses the statement CSV, with a BOM and quoted fields, and refuses another header', () => {
    const csv =
      '\uFEFFdate,amount,description,reference,counterparty,externalId\n' +
      '2026-03-01,-2500,"Monthly fee",F-1,,X-1\n' +
      '2026-03-02,10000,Deposit,,"Harbour ""Events""",\n';
    expect(parseExamplestanStatement(new TextEncoder().encode(csv))).toEqual([
      {
        date: '2026-03-01',
        amount: -2500n,
        description: 'Monthly fee',
        reference: 'F-1',
        externalId: 'X-1',
      },
      {
        date: '2026-03-02',
        amount: 10_000n,
        description: 'Deposit',
        counterparty: 'Harbour "Events"',
      },
    ]);
    expect(() => parseExamplestanStatement(new TextEncoder().encode('a,b\n1,2'))).toThrow(
      'examplestan.statement_header',
    );
  });
});

const plugins = [
  dummyCore(),
  ledger(),
  party(),
  item(),
  accounting(),
  budget(),
  inventory(),
  procurement(),
  eventsAgency(),
  examplestanPack({ holdQuotesAbove: 100_000n }),
  allowAllAuthorizer(),
] as const;
let t: TestCore<typeof plugins>;

beforeAll(async () => {
  t = await createTestCore({ plugins });
});
afterAll(async () => {
  await t.close();
});

async function books(): Promise<{ ctx: CallContext; ids: Record<string, string> }> {
  const ctx = testCallContext();
  await t.core.api.accounting.setup(
    {
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
      taxProviderId: 'examplestan-sales-tax',
    },
    ctx,
  );
  await t.core.api.accounting.createFiscalYear(
    { code: 'FY26', startDate: '2026-01-01', layout: 'monthly' },
    ctx,
  );
  const chart = await t.core.api.accounting.applyCoaTemplate(
    { templateId: 'examplestan-standard' },
    ctx,
  );
  const ids: Record<string, string> = {};
  for (const a of chart.accounts) ids[a.code] = a.id;
  return { ctx, ids };
}

describe('the pack in a core', () => {
  it('applies the chart, and every mapping it names resolves to an account', async () => {
    const { ctx } = await books();
    const { mappings, keys } = await t.core.api.accounting.listDefaultAccounts({}, ctx);
    const mapped = new Set(mappings.map((m) => m.key));
    for (const key of Object.keys(examplestanChart.mappings ?? {})) {
      expect(mapped.has(key), key).toBe(true);
    }
    expect(keys.filter((k) => k.required && !k.mapped)).toEqual([]);
  });

  it('wants a TIN on an Examplestan supplier', async () => {
    const ctx = testCallContext();
    const supplier = {
      kind: 'organization' as const,
      displayName: 'Port Timber',
      roles: [{ role: 'supplier' }],
      addresses: [{ purpose: 'billing' as const, lines: ['1 Quay'], country: 'XS' }],
    };
    await expect(t.core.api.party.create(supplier, ctx)).rejects.toMatchObject({
      code: 'PARTY_IDENTIFIER_INVALID',
      params: { reason: 'examplestan.supplier_tin_required' },
    });
    const ok = await t.core.api.party.create(
      { ...supplier, taxIdentifiers: [{ type: 'examplestan-tin', value: '1234-5678-4' }] },
      ctx,
    );
    expect(ok.taxIdentifiers).toMatchObject([{ type: 'examplestan-tin', value: '123456784' }]);
  });

  it('wants a tax category on every supplier order line', async () => {
    const { ctx } = await books();
    const api = t.core.api;
    const supplier = await api.party.create(
      {
        kind: 'organization',
        displayName: 'Quay Cement',
        roles: [{ role: 'supplier' }],
        taxIdentifiers: [{ type: 'examplestan-tin', value: '987654326' }],
      },
      ctx,
    );
    const bag = await api.item.createUnit({ code: 'bag', name: 'Bag' }, ctx);
    const cement = await api.item.createItem(
      { type: 'stock', name: 'Cement', stockUnitId: bag.id },
      ctx,
    );
    const store = await api.inventory.createLocation({ code: 'W', name: 'Warehouse' }, ctx);
    const line = { itemId: cement.id, quantity: '1', unitPrice: 500n, locationId: store.id };
    await expect(
      api.procurement.createOrder(
        { partyId: supplier.id, documentDate: '2026-03-01', lines: [line] },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'EXAMPLESTAN_TAX_CATEGORY_REQUIRED' });
    const order = await api.procurement.createOrder(
      {
        partyId: supplier.id,
        documentDate: '2026-03-01',
        lines: [{ ...line, taxCategory: 'standard' }],
      },
      ctx,
    );
    expect(order.status).toBe('draft');
  });

  it("holds an events agency quote above the pack's limit", async () => {
    const { ctx } = await books();
    const api = t.core.api;
    const contact = await api.dummy.createContact({ name: 'Gala Co', email: 'g@example.com' }, ctx);
    const customer = await api.party.create(
      { kind: 'organization', displayName: 'Gala Co', roles: [{ role: 'customer' }] },
      ctx,
    );
    const booking = await api['events-agency'].createBooking(
      { contactId: contact.id, partyId: customer.id, title: 'Gala' },
      ctx,
    );
    const submit = async (amount: bigint) => {
      const q = await api['events-agency'].createQuote(
        { bookingId: booking.id, amount, documentDate: '2026-05-01' },
        ctx,
      );
      return api['events-agency'].submitQuote({ id: q.id }, ctx);
    };
    expect((await submit(100_000n)).holdReason).toBeNull();
    expect((await submit(100_001n)).holdReason).toBe(EXAMPLESTAN_QUOTE_HOLD);
  });
});
