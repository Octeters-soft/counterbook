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
  return async (path: string, body: unknown) => {
    const res = await t.core.handler(
      new Request(`http://localhost/api${path}`, {
        method: 'POST',
        headers: { 'x-org': organizationId },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

interface Row {
  code: string;
  debit: string;
  credit: string;
  balance: string;
}

describe('accounting over HTTP', () => {
  it('sets up, applies the country chart, posts a journal, closes a period, reports', async () => {
    const post = client(testCallContext().organizationId ?? '');
    const setup = await post('/accounting/setup', {
      functionalCurrency: 'USD',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off',
    });
    expect(setup.status).toBe(200);
    expect(setup.body).toMatchObject({ functionalAsset: 'USD/2' });

    const year = await post('/accounting/fiscal-years', {
      code: 'FY26',
      startDate: '2026-01-01',
      layout: 'monthly',
    });
    const periods = year.body.periods as { id: string; startDate: string }[];
    expect(periods).toHaveLength(12);

    const chart = await post('/accounting/accounts/template', {
      templateId: 'examplestan-standard',
    });
    expect(chart.status).toBe(200);
    expect(chart.body.templateId).toBe('examplestan-standard');
    const again = await post('/accounting/accounts/template', { templateId: 'test-other' });
    expect(again.status).toBe(404);

    const draft = await post('/accounting/journals', {
      postingDate: '2026-01-10',
      currency: 'USD',
      description: 'Owner funds the company',
      lines: [
        { account: { code: '1010' }, debit: '500000' },
        { account: { code: '3100' }, credit: '500000' },
      ],
    });
    expect(draft.status).toBe(200);
    expect(draft.body).toMatchObject({ status: 'draft', number: null });
    const submitted = await post('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: draft.body.id,
    });
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({ status: 'posted', number: 'JV-FY26-00001' });

    const rent = await post('/accounting/journals', {
      postingDate: '2026-02-03',
      currency: 'USD',
      lines: [
        { account: { code: '5300' }, debit: '120000' },
        { account: { code: '1010' }, credit: '120000' },
      ],
    });
    await post('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: rent.body.id,
    });

    const january = periods[0]?.id;
    const closed = await post('/accounting/periods/close', {
      periodId: january,
      to: 'hardClosed',
    });
    expect(closed.body).toMatchObject({ state: 'hardClosed' });
    const late = await post('/accounting/journals', {
      postingDate: '2026-01-31',
      currency: 'USD',
      lines: [
        { account: { code: '5200' }, debit: '1000' },
        { account: { code: '1020' }, credit: '1000' },
      ],
    });
    const blocked = await post('/accounting/documents/submit', {
      documentType: 'accounting.journal',
      id: late.body.id,
    });
    expect(blocked.status).toBe(422);
    expect(blocked.body).toMatchObject({ code: 'PERIOD_CLOSED' });

    const tb = await post('/accounting/reports/trial-balance', { asOf: '2026-02-28' });
    expect(tb.status).toBe(200);
    expect(tb.body.totals).toEqual({ debit: '500000', credit: '500000' });
    const rows = Object.fromEntries((tb.body.rows as Row[]).map((r) => [r.code, r.balance]));
    expect(rows).toMatchObject({
      '1010': '380000',
      '3100': '500000',
      '5300': '120000',
      '1000': '380000',
      '5000': '120000',
    });
    expect(rows['5200']).toBeUndefined();

    const bs = await post('/accounting/reports/balance-sheet', { asOf: ['2026-02-28'] });
    expect(bs.body.earnings).toEqual({ currentYear: ['-120000'], priorYears: ['0'] });
    expect(bs.body.totals).toMatchObject({
      assets: ['380000'],
      liabilitiesAndEquity: ['380000'],
    });
  });
});
