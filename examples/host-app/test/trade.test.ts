// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCore, testCallContext } from 'counterbook/test-utils';
import type { TestCore } from 'counterbook/test-utils';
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
        return Promise.resolve(
          organizationId ? { actor: { type: 'user', userId: 'http' }, organizationId } : null,
        );
      },
    },
  });
});
afterAll(async () => {
  await t.close();
});

type Body = Record<string, unknown> & { id: string };

function client(organizationId: string) {
  return async (path: string, body: unknown) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

async function setUp(post: ReturnType<typeof client>) {
  const setup = await post('/accounting/setup', {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'warn',
    taxProviderId: 'examplestan-sales-tax',
    withholdingProviderId: 'examplestan-withholding',
  });
  expect(setup.status).toBe(200);
  await post('/accounting/fiscal-years', {
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  const chart = await post('/accounting/accounts/template', { templateId: 'examplestan-standard' });
  const ids: Record<string, string> = {};
  for (const a of chart.body.accounts as { code: string; id: string }[]) ids[a.code] = a.id;
  await post('/accounting/mappings', { key: 'events-agency.revenue', accountId: ids['4100'] });
  await post('/accounting/mappings', {
    key: 'events-agency.forfeitedDeposits',
    accountId: ids['4900'],
  });
  return ids;
}

describe('trade documents, payments and open items over HTTP', () => {
  it('runs a sales and purchase cycle with the country pack taxes and the industry plugin', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    await setUp(post);
    const providers = await t.core.handler(
      new Request('http://localhost/api/accounting/tax-providers', {
        headers: { 'x-org': organizationId },
      }),
    );
    expect(await providers.json()).toEqual({
      tax: [expect.objectContaining({ id: 'examplestan-sales-tax' })],
      withholding: [expect.objectContaining({ id: 'examplestan-withholding' })],
    });

    const customer = await post('/party/parties', {
      kind: 'organization',
      displayName: 'Harbour Events',
      roles: [{ role: 'customer', terms: { paymentTermsDays: 30, creditLimit: '1000000' } }],
    });
    const customerId = customer.body.id;
    const invoice = await post('/accounting/sales-invoices', {
      partyId: customerId,
      documentDate: '2026-03-02',
      currency: 'USD',
      lines: [
        { account: { code: '4100' }, amount: '10010', taxCategory: 'standard' },
        { account: { code: '4100' }, amount: '1050', taxCategory: 'reduced' },
      ],
    });
    expect(invoice.status).toBe(200);
    expect(invoice.body).toMatchObject({
      status: 'draft',
      dueDate: '2026-04-01',
      taxProviderVersion: 'examplestan-sales-tax/2026.1',
      taxLines: [
        { code: 'XS-VAT-standard', rate: '12', amount: '1200' },
        { code: 'XS-VAT-reduced', rate: '5', amount: '55' },
      ],
      totals: { net: '11060', tax: '1255', gross: '12315' },
    });
    const posted = await post('/accounting/documents/submit', {
      documentType: 'accounting.salesInvoice',
      id: invoice.body.id,
    });
    expect(posted.body).toMatchObject({ status: 'posted', number: 'SI-FY26-00001' });

    const contact = await post('/contacts', { name: 'Harbour Events', email: 'h@example.com' });
    const booking = await post('/events-agency/bookings', {
      contactId: contact.body.id,
      partyId: customerId,
      title: 'Summer gala',
    });
    const held = await post('/events-agency/bookings/invoice', {
      bookingId: booking.body.id,
      amount: '1500000',
      effectiveDate: '2026-03-05',
    });
    expect(held.status).toBe(200);
    expect(held.body).toMatchObject({
      status: 'submitted',
      holdReason: 'events-agency.large_booking_invoice',
      number: 'SI-FY26-00002',
    });
    const resumed = await post('/accounting/documents/resume', {
      documentType: 'accounting.salesInvoice',
      id: held.body.id,
      outcome: 'approved',
    });
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ status: 'posted', holdReason: null });
    const ctx = { actor: { type: 'user' as const, userId: 'http' }, organizationId };
    const postedForCustomer = await t.core.api.accounting.listDocuments(
      { partyId: customerId, status: 'posted' },
      ctx,
    );
    expect(postedForCustomer.items).toHaveLength(2);

    const deposit = await post('/accounting/payments', {
      direction: 'in',
      partyId: customerId,
      method: 'transfer',
      account: { code: '1010' },
      amount: '200000',
      postingDate: '2026-03-06',
      currency: 'USD',
      purpose: 'advance',
    });
    await post('/accounting/documents/submit', {
      documentType: 'accounting.receipt',
      id: deposit.body.id,
    });
    const forfeited = await post('/events-agency/bookings/forfeit-deposit', {
      bookingId: booking.body.id,
      receiptId: deposit.body.id,
      amount: '50000',
      date: '2026-03-07',
    });
    expect(forfeited.status).toBe(200);
    const deposits = await post('/accounting/reports/document-outstanding', {
      documentId: deposit.body.id,
    });
    expect(deposits.body).toMatchObject({ side: 'cr', original: '200000', outstanding: '150000' });
    const applied = await post('/accounting/allocations', {
      from: { documentId: deposit.body.id },
      to: { documentId: invoice.body.id },
      amount: '12315',
      date: '2026-03-08',
    });
    expect(applied.status).toBe(200);
    const over = await post('/accounting/allocations', {
      from: { documentId: deposit.body.id },
      to: { documentId: invoice.body.id },
      amount: '1',
      date: '2026-03-08',
    });
    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({ code: 'ACCOUNTING_OVER_ALLOCATION' });

    const withTin = await post('/party/parties', {
      kind: 'organization',
      displayName: 'Lights Ltd',
      roles: [{ role: 'supplier', terms: { paymentTermsDays: 10 } }],
      taxIdentifiers: [{ type: 'examplestan-tin', value: '123456784' }],
    });
    expect(withTin.status).toBe(200);
    const withoutTin = await post('/party/parties', {
      kind: 'person',
      displayName: 'Sam Sound',
      roles: [{ role: 'supplier' }],
    });
    const bill = await post('/accounting/purchase-bills', {
      partyId: withTin.body.id,
      documentDate: '2026-03-10',
      currency: 'USD',
      lines: [{ account: { code: '5300' }, amount: '100000', taxCategory: 'standard' }],
    });
    expect(bill.body).toMatchObject({
      taxLines: [{ amount: '12000', recoverable: true }],
      totals: { gross: '112000' },
    });
    await post('/accounting/documents/submit', {
      documentType: 'accounting.purchaseBill',
      id: bill.body.id,
    });
    const untaxed = await post('/accounting/purchase-bills', {
      partyId: withoutTin.body.id,
      documentDate: '2026-03-10',
      currency: 'USD',
      lines: [{ account: { code: '5300' }, amount: '10000', taxCategory: 'standard' }],
    });
    expect(untaxed.body).toMatchObject({ taxLines: [{ amount: '1200', recoverable: false }] });
    await post('/accounting/documents/submit', {
      documentType: 'accounting.purchaseBill',
      id: untaxed.body.id,
    });
    const pay = await post('/accounting/payments', {
      direction: 'out',
      partyId: withTin.body.id,
      method: 'transfer',
      account: { code: '1010' },
      amount: '107000',
      postingDate: '2026-03-15',
      currency: 'USD',
      allocations: [{ documentId: bill.body.id, amount: '112000' }],
    });
    expect(pay.body).toMatchObject({
      withholdingLines: [{ code: 'XS-WHT', rate: '5', base: '100000', amount: '5000' }],
      totals: { allocated: '112000', withholding: '5000', remainder: '0' },
    });
    const paid = await post('/accounting/documents/submit', {
      documentType: 'accounting.payment',
      id: pay.body.id,
    });
    expect(paid.body).toMatchObject({ status: 'posted', number: 'PV-FY26-00001' });

    const ageing = await post('/accounting/reports/ageing', {
      side: 'receivable',
      asOf: '2026-03-31',
      buckets: [0, 30, 60],
    });
    expect(ageing.status).toBe(200);
    expect(ageing.body.totals).toEqual({
      buckets: ['1500000', '0', '0', '0'],
      unapplied: '0',
      retention: '0',
      advance: '-137685',
      total: '1362315',
    });
    const payable = await post('/accounting/reports/ageing', {
      side: 'payable',
      asOf: '2026-03-31',
      buckets: [0, 30],
    });
    expect(payable.body.totals).toMatchObject({ total: '11200' });
    const statement = await post('/accounting/reports/party-statement', {
      partyId: customerId,
      from: '2026-03-01',
      to: '2026-03-31',
      showAllocations: false,
    });
    expect(statement.body).toMatchObject({ opening: '0', closing: '1362315', next: null });
    const tb = await post('/accounting/reports/trial-balance', { asOf: '2026-03-31' });
    const rows = Object.fromEntries(
      (tb.body.rows as { code: string; balance: string }[]).map((r) => [r.code, r.balance]),
    );
    expect(rows).toMatchObject({
      '1300': '12000',
      '2200': '1255',
      '2250': '5000',
      '4900': '50000',
      '5300': '111200',
    });
    const totals = tb.body.totals as { debit: string; credit: string };
    expect(totals.debit).toBe(totals.credit);
  });
});
