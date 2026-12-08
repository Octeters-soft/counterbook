// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testCallContext } from '@counterbook/test-utils';
import { eq } from 'drizzle-orm';
import { fiscalPeriodStatusHistory } from '../src/schema.js';
import { clerk, newOrg, postJournal, setup } from './helpers.js';
import type { T } from './helpers.js';

let t: T;
beforeAll(async () => {
  t = await setup();
});
afterAll(async () => {
  await t.close();
});

const base = {
  functionalCurrency: 'USD',
  currencyPrecision: 2,
  timezone: 'Asia/Dubai',
  fiscalYearStart: { month: 4, day: 1 },
  creditLimitPolicy: 'warn' as const,
};

describe('setup and fiscal calendar', () => {
  it('refuses every service until setup, then stores explicit settings', async () => {
    const ctx = testCallContext();
    await expect(t.core.api.accounting.getSettings({}, ctx)).rejects.toMatchObject({
      code: 'ACCOUNTING_NOT_SET_UP',
    });
    await expect(
      t.core.api.accounting.createFiscalYear(
        { code: 'FY', startDate: '2026-04-01', layout: 'monthly' },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_NOT_SET_UP' });
    await expect(
      t.core.api.accounting.setup({ ...base, timezone: 'Mars/Olympus' }, ctx),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      t.core.api.accounting.setup({ ...base, fiscalYearStart: { month: 2, day: 30 } }, ctx),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const withoutCurrency: Partial<typeof base> = { ...base };
    delete withoutCurrency.functionalCurrency;
    await expect(
      t.core.api.accounting.setup(withoutCurrency as typeof base, ctx),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const s = await t.core.api.accounting.setup(base, ctx);
    expect(s).toMatchObject({
      functionalAsset: 'USD/2',
      timezone: 'Asia/Dubai',
      fiscalYearStart: { month: 4, day: 1 },
      creditLimitPolicy: 'warn',
      maxFutureDays: null,
      backdateLimitDays: null,
    });
    const again = await t.core.api.accounting.setup({ ...base, functionalCurrency: 'EUR' }, ctx);
    expect(again.functionalAsset).toBe('EUR/2');
  });

  it('generates monthly periods aligned to the fiscal-year start, contiguous years only', async () => {
    const ctx = testCallContext();
    await t.core.api.accounting.setup(base, ctx);
    await expect(
      t.core.api.accounting.createFiscalYear(
        { code: 'FY26', startDate: '2026-01-01', layout: 'monthly' },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_FISCAL_YEAR_INVALID',
      params: { reason: 'start_not_fiscal_year_start' },
    });
    const fy = await t.core.api.accounting.createFiscalYear(
      { code: 'FY26', startDate: '2026-04-01', layout: 'monthly' },
      ctx,
    );
    expect(fy).toMatchObject({ startDate: '2026-04-01', endDate: '2027-03-31', status: 'open' });
    expect(fy.periods).toHaveLength(12);
    expect(fy.periods[0]).toMatchObject({
      number: 1,
      startDate: '2026-04-01',
      endDate: '2026-04-30',
    });
    expect(fy.periods[10]).toMatchObject({ startDate: '2027-02-01', endDate: '2027-02-28' });
    expect(fy.periods[11]).toMatchObject({ startDate: '2027-03-01', endDate: '2027-03-31' });

    await expect(
      t.core.api.accounting.createFiscalYear(
        { code: 'FY28', startDate: '2028-04-01', layout: 'monthly' },
        ctx,
      ),
    ).rejects.toMatchObject({ params: { reason: 'not_contiguous' } });
    await expect(
      t.core.api.accounting.createFiscalYear(
        { code: 'FY26', startDate: '2027-04-01', layout: 'monthly' },
        ctx,
      ),
    ).rejects.toMatchObject({ params: { reason: 'code_taken' } });
    // The same year again is a replay, not a conflict.
    await expect(
      t.core.api.accounting.createFiscalYear(
        { code: 'FY26', startDate: '2026-04-01', layout: 'monthly' },
        ctx,
      ),
    ).resolves.toEqual(fy);

    const custom = await t.core.api.accounting.createFiscalYear(
      {
        code: 'FY27',
        startDate: '2027-04-01',
        layout: {
          periods: [
            { endDate: '2027-04-28' },
            { endDate: '2027-05-26' },
            { endDate: '2027-06-30' },
            { endDate: '2028-03-31' },
          ],
        },
      },
      ctx,
    );
    expect(custom.periods.map((p) => [p.startDate, p.endDate])).toEqual([
      ['2027-04-01', '2027-04-28'],
      ['2027-04-29', '2027-05-26'],
      ['2027-05-27', '2027-06-30'],
      ['2027-07-01', '2028-03-31'],
    ]);
    const prior = await t.core.api.accounting.createFiscalYear(
      { code: 'FY25', startDate: '2025-04-01', layout: 'monthly' },
      ctx,
    );
    expect(prior.endDate).toBe('2026-03-31');
    const listed = await t.core.api.accounting.listPeriods(
      { from: '2026-03-15', to: '2026-04-15' },
      ctx,
    );
    expect(listed.map((p) => p.fiscalYearCode)).toEqual(['FY25', 'FY26']);
  });

  it('locks the functional currency once journal entries exist', async () => {
    const org = await newOrg(t);
    await postJournal(t, org.ctx, {
      date: '2026-01-10',
      lines: [
        { code: '1100', dr: 100n },
        { code: '3100', cr: 100n },
      ],
    });
    const settings = {
      functionalCurrency: 'EUR',
      currencyPrecision: 2,
      timezone: 'UTC',
      fiscalYearStart: { month: 1, day: 1 },
      creditLimitPolicy: 'off' as const,
    };
    await expect(t.core.api.accounting.setup(settings, org.ctx)).rejects.toMatchObject({
      code: 'ACCOUNTING_SETTINGS_LOCKED',
      params: { field: 'functionalCurrency' },
    });
    const ok = await t.core.api.accounting.setup(
      { ...settings, functionalCurrency: 'USD', backdateLimitDays: 400 },
      org.ctx,
    );
    expect(ok.backdateLimitDays).toBe(400);
  });
});

describe('periods', () => {
  it('closes in order, soft then hard, and records every change', async () => {
    const org = await newOrg(t);
    const [jan, feb] = org.periods;
    await expect(
      t.core.api.accounting.closePeriod({ periodId: feb!.id, to: 'softClosed' }, org.ctx),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_PERIOD_ORDER',
      params: { blockingPeriodId: jan!.id },
    });
    const soft = await t.core.api.accounting.closePeriod(
      { periodId: jan!.id, to: 'softClosed', reason: 'month end' },
      org.ctx,
    );
    expect(soft.state).toBe('softClosed');
    await expect(
      t.core.api.accounting.closePeriod({ periodId: jan!.id, to: 'softClosed' }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INVALID_STATE' });
    await t.core.api.accounting.closePeriod({ periodId: feb!.id, to: 'hardClosed' }, org.ctx);
    await t.core.api.accounting.closePeriod({ periodId: jan!.id, to: 'hardClosed' }, org.ctx);

    await expect(
      t.core.api.accounting.reopenPeriod({ periodId: jan!.id }, clerk(org.ctx)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const reopened = await t.core.api.accounting.reopenPeriod(
      { periodId: jan!.id, to: 'softClosed' },
      org.ctx,
    );
    expect(reopened.state).toBe('softClosed');
    const open = await t.core.api.accounting.reopenPeriod({ periodId: jan!.id }, clerk(org.ctx));
    expect(open.state).toBe('open');

    const changes = await t.db
      .select()
      .from(fiscalPeriodStatusHistory)
      .where(eq(fiscalPeriodStatusHistory.periodId, jan!.id));
    expect(changes.map((c) => `${c.fromStatus}>${c.toStatus}`)).toEqual([
      'open>softClosed',
      'softClosed>hardClosed',
      'hardClosed>softClosed',
      'softClosed>open',
    ]);
    await expect(
      t.db
        .update(fiscalPeriodStatusHistory)
        .set({ reason: 'x' })
        .where(eq(fiscalPeriodStatusHistory.periodId, jan!.id)),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
  });
});
