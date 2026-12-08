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

type Body = Record<string, unknown> & { id?: string; code?: string };

function client(organizationId: string) {
  return async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId, ...headers },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

async function setUp(post: ReturnType<typeof client>) {
  expect(
    (
      await post('/accounting/setup', {
        functionalCurrency: 'USD',
        currencyPrecision: 2,
        timezone: 'UTC',
        fiscalYearStart: { month: 1, day: 1 },
        creditLimitPolicy: 'off',
      })
    ).status,
  ).toBe(200);
  const year = await post('/accounting/fiscal-years', {
    code: 'FY26',
    startDate: '2026-01-01',
    layout: 'monthly',
  });
  const chart = await post('/accounting/accounts/template', { templateId: 'examplestan-standard' });
  const ids: Record<string, string> = {};
  for (const account of chart.body.accounts as { code: string; id: string }[]) {
    ids[account.code] = account.id;
  }
  return { periods: year.body.periods as { id: string; startDate: string }[], ids };
}

describe('retention, guarantees, periods and currency end to end', () => {
  it('releases retention after a partial receipt and shows it in ageing', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    await setUp(post);
    const customer = await post('/party/parties', {
      kind: 'organization',
      displayName: 'Northwind',
      roles: [{ role: 'customer', terms: { paymentTermsDays: 30 } }],
    });
    const advance = await post('/accounting/payments', {
      direction: 'in',
      partyId: customer.body.id,
      method: 'transfer',
      account: { code: '1010' },
      amount: '20000',
      postingDate: '2026-02-01',
      currency: 'USD',
      purpose: 'advance',
    });
    expect(
      (
        await post('/accounting/documents/submit', {
          documentType: 'accounting.receipt',
          id: advance.body.id,
        })
      ).body.status,
    ).toBe('posted');
    const invoice = await post('/accounting/sales-invoices', {
      partyId: customer.body.id,
      documentDate: '2026-02-10',
      currency: 'USD',
      lines: [{ account: { code: '4100' }, amount: '100000' }],
      retention: { percent: '10' },
      advanceRecoveries: [{ paymentId: advance.body.id, amount: '20000' }],
    });
    const posted = await post('/accounting/documents/submit', {
      documentType: 'accounting.salesInvoice',
      id: invoice.body.id,
    });
    expect(posted.body).toMatchObject({ status: 'posted' });
    const receipt = await post('/accounting/payments', {
      direction: 'in',
      partyId: customer.body.id,
      method: 'transfer',
      account: { code: '1010' },
      amount: '30000',
      postingDate: '2026-02-20',
      currency: 'USD',
      allocations: [{ documentId: invoice.body.id, amount: '30000' }],
    });
    await post('/accounting/documents/submit', {
      documentType: 'accounting.receipt',
      id: receipt.body.id,
    });
    const aged = await post('/accounting/reports/ageing', {
      side: 'receivable',
      asOf: '2026-02-28',
      buckets: [30],
      partyIds: [customer.body.id],
    });
    expect(aged.body).toMatchObject({
      totals: { retention: '10000' },
    });
    const released = await post('/accounting/retention/release', {
      documentId: invoice.body.id,
      date: '2026-03-01',
    });
    expect(released.body).toMatchObject({ amount: '10000', status: 'posted' });
  });

  it('alerts once when a guarantee is about to expire', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    await setUp(post);
    const bank = await post('/party/parties', {
      kind: 'organization',
      displayName: 'Harbor Bank',
      roles: [{ role: 'bank', terms: {} }],
    });
    const beneficiary = await post('/party/parties', {
      kind: 'organization',
      displayName: 'Beneficiary',
      roles: [{ role: 'customer', terms: {} }],
    });
    const issued = await post('/accounting/guarantees', {
      direction: 'given',
      type: 'bid',
      issuingBankPartyId: bank.body.id,
      counterpartyPartyId: beneficiary.body.id,
      referenceNo: 'LG-E2E',
      amount: '80000',
      issueDate: '2026-01-15',
      expiryDate: '2026-06-01',
      alertDaysBefore: [30],
    });
    const first = await post('/accounting/guarantees/scan', { asOf: '2026-05-02' });
    expect(first.body.expiring).toEqual([issued.body.id]);
    const second = await post('/accounting/guarantees/scan', { asOf: '2026-05-02' });
    expect(second.body.expiring).toEqual([]);
    const exposure = await post('/accounting/reports/contingent-exposure', { asOf: '2026-03-01' });
    expect(exposure.body.given).toBe('80000');
  });

  it('rejects a posting into a hard-closed period', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    const { periods } = await setUp(post);
    const january = periods.find((period) => period.startDate === '2026-01-01');
    await post('/accounting/periods/close', { periodId: january?.id, to: 'hardClosed' });
    const rejected = await post('/accounting/journals', {
      postingDate: '2026-01-20',
      currency: 'USD',
      lines: [
        { account: { code: '1010' }, debit: '10' },
        { account: { code: '3100' }, credit: '10' },
      ],
    });
    expect(rejected.status).toBe(200);
    const submitted = await post('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: rejected.body.id,
    });
    expect(submitted.status).toBe(422);
    expect(submitted.body.code).toBe('PERIOD_CLOSED');
  });

  it('rejects a document in another currency', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    await setUp(post);
    const rejected = await post('/accounting/journals', {
      postingDate: '2026-01-20',
      currency: 'EUR',
      lines: [
        { account: { code: '1010' }, debit: '10' },
        { account: { code: '3100' }, credit: '10' },
      ],
    });
    expect(rejected.status).toBe(422);
    expect(rejected.body.code).toBe('CURRENCY_NOT_SUPPORTED');
  });

  it('returns the original journal when the same idempotency key is replayed', async () => {
    const organizationId = testCallContext().organizationId ?? '';
    const post = client(organizationId);
    await setUp(post);
    const body = {
      postingDate: '2026-01-20',
      currency: 'USD',
      lines: [
        { account: { code: '1010' }, debit: '25' },
        { account: { code: '3100' }, credit: '25' },
      ],
    };
    const headers = { 'idempotency-key': 'journal-replay-1' };
    const first = await post('/accounting/journals', body, headers);
    const second = await post('/accounting/journals', body, headers);
    expect(first.status).toBe(200);
    expect(second.body).toEqual(first.body);
    const submitted = await post(
      '/accounting/documents/submit',
      { documentType: 'accounting.journal', id: first.body.id },
      { 'idempotency-key': 'journal-submit-1' },
    );
    const replayed = await post(
      '/accounting/documents/submit',
      { documentType: 'accounting.journal', id: first.body.id },
      { 'idempotency-key': 'journal-submit-1' },
    );
    expect(replayed.body).toEqual(submitted.body);
    expect(submitted.body.status).toBe('posted');
  });
});
