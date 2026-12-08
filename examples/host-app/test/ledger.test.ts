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

function client(organizationId: string) {
  return async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId, ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

async function setUpAccounting(post: ReturnType<typeof client>) {
  await post('/accounting/setup', {
    functionalCurrency: 'USD',
    currencyPrecision: 2,
    timezone: 'UTC',
    fiscalYearStart: { month: 1, day: 1 },
    creditLimitPolicy: 'off',
  });
  await post('/accounting/fiscal-years', {
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  const chart = await post('/accounting/accounts/template', { templateId: 'examplestan-standard' });
  const ids: Record<string, string> = {};
  for (const a of chart.body.accounts as { code: string; id: string }[]) ids[a.code] = a.id;
  await post('/accounting/mappings', { key: 'events-agency.revenue', accountId: ids['4100'] });
  return ids;
}

describe('the industry plugin posts through accounting over HTTP', () => {
  it('invoices a booking as a sales invoice, guarded by the booking link', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    const ids = await setUpAccounting(post);
    const contact = await post('/contacts', { name: 'Ledger Client', email: 'l@example.com' });
    const customer = await post('/party/parties', {
      kind: 'organization',
      displayName: 'Ledger Client Ltd',
      roles: [{ role: 'customer', terms: { paymentTermsDays: 14 } }],
    });
    const partyId = customer.body.id as string;
    const booking = await post('/events-agency/bookings', {
      contactId: contact.body.id,
      partyId,
      title: 'Gala',
    });
    const bookingId = booking.body.id as string;

    const invoice = { bookingId, amount: '125000', effectiveDate: '2026-06-01' };
    const invoiced = await post('/events-agency/bookings/invoice', invoice);
    expect(invoiced.status).toBe(200);
    expect(invoiced.body).toMatchObject({
      documentType: 'accounting.salesInvoice',
      status: 'posted',
      number: 'SI-FY26-00001',
      partyId,
      dueDate: '2026-06-15',
      source: { type: 'events-agency.booking', id: bookingId },
      dimensions: { booking: bookingId },
      totals: { net: '125000', receivable: '125000' },
    });
    const invoiceId = invoiced.body.id as string;
    const replay = await post('/events-agency/bookings/invoice', invoice);
    expect(replay.body.id).toBe(invoiceId);
    const ctx = { actor: { type: 'user' as const, userId: 'http' }, organizationId };
    const listed = await t.core.api['events-agency'].listBookings(
      { contactId: contact.body.id as string },
      ctx,
    );
    expect(listed).toEqual([
      {
        id: bookingId,
        contactId: contact.body.id,
        partyId,
        invoiceId,
        title: 'Gala',
        branchId: null,
      },
    ]);

    const item = `acct:${ids['1100'] ?? ''}:party:${partyId}:dr:${invoiceId}`;
    const tx = await t.core.api.ledger.getTransactionByReference(
      { book: 'gl', reference: `accounting:salesInvoice:${invoiceId}:post` },
      ctx,
    );
    expect(tx).toMatchObject({
      metadata: { sourceType: 'events-agency.booking', sourceId: bookingId },
      entries: [
        {
          account: `acct:${ids['4100'] ?? ''}`,
          amount: -125_000n,
          dimensions: { booking: bookingId },
        },
        { account: item, amount: 125_000n, dimensions: { booking: bookingId } },
      ],
    });
    const balance = await post('/ledger/balance', {
      book: 'gl',
      account: item,
      asset: 'USD/2',
      dimensions: { booking: bookingId },
    });
    expect(balance.body).toMatchObject({ posted: '125000' });

    const lines = (dimensions: Record<string, string>) => [
      { account: { code: '1150' }, amount: '5', dimensions },
      { account: { code: '4100' }, amount: '-5', dimensions },
    ];
    const unlinked = await post('/accounting/postings', {
      reference: 'manual-1',
      postingDate: '2026-06-02',
      source: { type: 'manual', id: '1' },
      lines: lines({ booking: bookingId }),
    });
    expect(unlinked.status).toBe(422);
    expect(unlinked.body).toMatchObject({ code: 'EVENTS_AGENCY_BOOKING_POSTING_UNLINKED' });

    const unknown = await post('/accounting/postings', {
      reference: 'manual-2',
      postingDate: '2026-06-02',
      source: { type: 'manual', id: '2' },
      lines: lines({ booking: '00000000-0000-7000-8000-000000000000' }),
    });
    expect(unknown.status).toBe(422);
    expect(unknown.body).toMatchObject({ code: 'ACCOUNTING_DIMENSION_VALUE_INVALID' });

    const direct = await post('/ledger/transactions', {
      book: 'gl',
      reference: 'manual-3',
      effectiveDate: '2026-06-02',
      entries: [
        { account: `acct:${ids['1010'] ?? ''}`, asset: 'USD/2', amount: '5' },
        { account: `acct:${ids['4100'] ?? ''}`, asset: 'USD/2', amount: '-5' },
      ],
    });
    expect(direct.status).toBe(422);
    expect(direct.body).toMatchObject({ code: 'ACCOUNTING_GL_WRITE_OUTSIDE_ACCOUNTING' });

    const unbalanced = await post('/accounting/postings', {
      reference: 'manual-4',
      postingDate: '2026-06-02',
      source: { type: 'manual', id: '4' },
      lines: [
        { account: { code: '1010' }, amount: '5' },
        { account: { code: '4100' }, amount: '-4' },
      ],
    });
    expect(unbalanced.status).toBe(422);
    expect(unbalanced.body).toMatchObject({ code: 'ACCOUNTING_UNBALANCED' });
  });
});

describe('the country pack extends the ledger', () => {
  it('registers a statistical book that keeps regional headcounts from going negative', async () => {
    const ctx = testCallContext();
    const census = await t.core.api.ledger.post(
      {
        book: 'examplestan-statistics',
        reference: 'census-2026',
        effectiveDate: '2026-06-01',
        metadata: { census: '2026' },
        entries: [
          { account: 'headcount:region:north', asset: 'EMPLOYEE/0', amount: 12n },
          { account: 'headcount:total', asset: 'EMPLOYEE/0', amount: -12n },
        ],
      },
      ctx,
    );
    expect(census.book).toBe('examplestan-statistics');
    await expect(
      t.core.api.ledger.post(
        {
          book: 'examplestan-statistics',
          reference: 'census-bad',
          effectiveDate: '2026-06-01',
          entries: [
            { account: 'headcount:region:south', asset: 'EMPLOYEE/0', amount: 1n },
            { account: 'headcount:total', asset: 'EMPLOYEE/0', amount: -1n },
          ],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_METADATA_INVALID' });
    await expect(
      t.core.api.ledger.post(
        {
          book: 'examplestan-statistics',
          reference: 'census-leavers',
          effectiveDate: '2026-06-02',
          metadata: { census: '2026' },
          entries: [
            { account: 'headcount:region:north', asset: 'EMPLOYEE/0', amount: -13n },
            { account: 'headcount:total', asset: 'EMPLOYEE/0', amount: 13n },
          ],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_BOUNDS_EXCEEDED' });
  });
});
