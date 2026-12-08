// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonical, golden, goldenDir } from './golden/harness.js';
import { customer, newOrg, postJournal, rollup, setup, supplier } from './helpers.js';
import type { Org, T } from './helpers.js';

let t: T;
beforeAll(async () => {
  t = await setup();
});
afterAll(async () => {
  await t.close();
});

async function yearOf(org: Org) {
  const [year] = await t.core.api.accounting.listFiscalYears({}, org.ctx);
  if (!year) throw new Error('fiscal year missing');
  return year;
}

async function closeThrough(org: Org, to: 'softClosed' | 'hardClosed', lastHard = false) {
  const year = await yearOf(org);
  const periods = [...year.periods].sort((a, b) => a.startDate.localeCompare(b.startDate));
  for (const [i, period] of periods.entries()) {
    const hard = lastHard && i === periods.length - 1;
    await t.core.api.accounting.closePeriod(
      { periodId: period.id, to: hard ? 'hardClosed' : to },
      org.ctx,
    );
  }
  return year;
}

describe('year-end close and cash flow', () => {
  it('closes into retained earnings, keeps the profit and loss, and re-closes the difference', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    await postJournal(t, org.ctx, {
      date: '2026-03-15',
      lines: [
        { code: '1100', dr: 1_000n },
        { code: '4100', cr: 1_000n },
      ],
    });
    const year = await closeThrough(org, 'softClosed', true);
    await expect(api.closeFiscalYear({ fiscalYearId: year.id }, org.ctx)).rejects.toMatchObject({
      code: 'ACCOUNTING_YEAR_NOT_READY',
      params: { reason: 'hard_closed' },
    });
    const last = year.periods[year.periods.length - 1];
    if (!last) throw new Error('period missing');
    await api.reopenPeriod({ periodId: last.id, to: 'softClosed' }, org.ctx);

    const closed = await api.closeFiscalYear({ fiscalYearId: year.id }, org.ctx);
    expect(closed).toMatchObject({ posted: true, run: 1, netProfit: 1_000n, status: 'closed' });
    const pl = await api.profitAndLoss(
      { periods: [{ from: '2026-01-01', to: '2026-12-31' }] },
      org.ctx,
    );
    expect(pl.totals.netProfit).toEqual([1_000n]);
    const sheet = await api.balanceSheet({ asOf: ['2026-12-31'] }, org.ctx);
    expect(sheet.earnings.currentYear).toEqual([0n]);
    const retained = sheet.rows.find((row) => row.code === '3200');
    expect(retained?.amounts).toEqual([1_000n]);
    const flow = await api.cashFlow({ from: '2026-01-01', to: '2026-12-31' }, org.ctx);
    expect(flow.netProfit).toBe(1_000n);
    expect(flow.netCash).toBe(flow.cashChange);
    await expect(
      api.reopenPeriod({ periodId: last.id, to: 'open' }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INVALID_STATE' });

    await api.postAdjustment(
      {
        postingDate: '2026-12-20',
        currency: 'USD',
        lines: [
          { account: { code: '5100' }, debit: 100n },
          { account: { code: '1100' }, credit: 100n },
        ],
      },
      org.ctx,
    );
    const again = await api.closeFiscalYear({ fiscalYearId: year.id }, org.ctx);
    expect(again).toMatchObject({ posted: true, run: 2, netProfit: -100n });
    const after = await api.profitAndLoss(
      { periods: [{ from: '2026-01-01', to: '2026-12-31' }] },
      org.ctx,
    );
    expect(after.totals.netProfit).toEqual([900n]);
    golden(goldenDir('year-end'), 'profit-and-loss', canonical(after, org.acct));
    await rollup(t, org.ctx);
    const rolled = await api.profitAndLoss(
      { periods: [{ from: '2026-01-01', to: '2026-12-31' }] },
      org.ctx,
    );
    expect(canonical(rolled, org.acct)).toEqual(canonical(after, org.acct));
  });

  it('reconciles the indirect cash flow to the change in cash', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    await postJournal(t, org.ctx, {
      date: '2026-01-10',
      lines: [
        { code: '1100', dr: 500n },
        { code: '4100', cr: 500n },
      ],
    });
    await postJournal(t, org.ctx, {
      date: '2026-01-20',
      lines: [
        { code: '1500', dr: 200n },
        { code: '1100', cr: 200n },
      ],
    });
    const flow = await api.cashFlow({ from: '2026-01-01', to: '2026-01-31' }, org.ctx);
    expect(flow.netProfit).toBe(500n);
    expect(flow.cashChange).toBe(300n);
    expect(flow.netCash).toBe(flow.cashChange);
    const investing = flow.sections.find((section) => section.category === 'investing');
    expect(investing?.total).toBe(-200n);
    golden(goldenDir('cash-flow'), 'cash-flow', canonical(flow, org.acct));
    await rollup(t, org.ctx);
    const after = await api.cashFlow({ from: '2026-01-01', to: '2026-01-31' }, org.ctx);
    expect(canonical(after, org.acct)).toEqual(canonical(flow, org.acct));
  });
});

describe('opening balances', () => {
  it('imports the ledger and party items so opening equity nets to zero', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    const equity = await api.createAccount(
      {
        code: '3900',
        name: 'Opening balance equity',
        type: 'equity',
        subtype: 'openingBalanceEquity',
        parentCode: '3000',
      },
      org.ctx,
    );
    org.acct['3900'] = equity.id;
    await api.setDefaultAccount({ key: 'openingBalanceEquity', accountId: equity.id }, org.ctx);
    await expect(
      api.importGlOpeningBalances(
        {
          batchRef: 'cutover',
          goLiveDate: '2026-01-01',
          lines: [{ account: { code: '1200' }, amount: 1n }],
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_OPENING_PARTY_DEFAULT_ACCOUNT' });

    const gl = await api.importGlOpeningBalances(
      {
        batchRef: 'cutover',
        goLiveDate: '2026-01-01',
        lines: [
          { account: { code: '1100' }, amount: 1_000n },
          { account: { code: '3100' }, amount: -1_500n },
        ],
      },
      org.ctx,
    );
    expect(gl.plug).toBe(500n);
    const again = await api.importGlOpeningBalances(
      {
        batchRef: 'cutover',
        goLiveDate: '2026-01-01',
        lines: [
          { account: { code: '1100' }, amount: 1_000n },
          { account: { code: '3100' }, amount: -1_500n },
        ],
      },
      org.ctx,
    );
    expect(again.postedEntryId).toBe(gl.postedEntryId);
    await expect(
      api.importGlOpeningBalances(
        {
          batchRef: 'cutover',
          goLiveDate: '2026-01-01',
          lines: [{ account: { code: '1100' }, amount: 2n }],
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const c1 = await customer(t, org.ctx);
    const party = await api.importPartyOpeningBalances(
      {
        batchRef: 'cutover-ar',
        goLiveDate: '2026-01-01',
        items: [
          {
            partyId: c1.id,
            role: 'customer',
            account: { code: '1200' },
            documentRef: 'OLD-1',
            documentDate: '2025-11-01',
            dueDate: '2025-12-01',
            amount: 500n,
            side: 'dr',
          },
        ],
      },
      org.ctx,
    );
    expect(party.residual).toBe(0n);
    expect(party.documentIds).toHaveLength(1);
    const aged = await api.ageing(
      { side: 'receivable', asOf: '2026-01-31', buckets: [30, 60], partyIds: [c1.id] },
      org.ctx,
    );
    expect(aged.items).toEqual([
      expect.objectContaining({
        partyId: c1.id,
        documentId: party.documentIds[0],
        dueDate: '2025-12-01',
        number: 'OI-FY26-00001',
        amount: 500n,
      }),
    ]);
    golden(goldenDir('opening'), 'ageing', canonical(aged, org.acct));
  });
});

describe('year-end close after later changes', () => {
  it('closes an income account that was deactivated after it was posted to', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    await postJournal(t, org.ctx, {
      date: '2026-03-15',
      lines: [
        { code: '1100', dr: 700n },
        { code: '4100', cr: 700n },
      ],
    });
    await api.deactivateAccount({ accountId: org.acct['4100'] ?? '' }, org.ctx);
    const year = await closeThrough(org, 'softClosed');
    const closed = await api.closeFiscalYear({ fiscalYearId: year.id }, org.ctx);
    expect(closed).toMatchObject({ posted: true, netProfit: 700n, status: 'closed' });
  });
});

describe('supplier opening items', () => {
  it('posts a credit opening item that payments can settle', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    const equity = await api.createAccount(
      {
        code: '3900',
        name: 'Opening balance equity',
        type: 'equity',
        subtype: 'openingBalanceEquity',
        parentCode: '3000',
      },
      org.ctx,
    );
    await api.setDefaultAccount({ key: 'openingBalanceEquity', accountId: equity.id }, org.ctx);
    const s1 = await supplier(t, org.ctx);
    const opened = await api.importPartyOpeningBalances(
      {
        batchRef: 'cutover-ap',
        goLiveDate: '2026-01-01',
        items: [
          {
            partyId: s1.id,
            role: 'supplier',
            account: { code: '2100' },
            documentRef: 'OLD-BILL-1',
            dueDate: '2026-01-31',
            amount: 300n,
            side: 'cr',
          },
        ],
      },
      org.ctx,
    );
    const documentId = opened.documentIds[0] ?? '';
    expect((await api.documentOutstanding({ documentId }, org.ctx)).outstanding).toBe(300n);
    const paid = await api.createPayment(
      {
        direction: 'out',
        partyId: s1.id,
        method: 'cash',
        account: { code: '1100' },
        amount: 300n,
        postingDate: '2026-01-15',
        currency: 'USD',
        allocations: [{ documentId, amount: 300n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.payment', id: paid.id }, org.ctx);
    expect((await api.documentOutstanding({ documentId }, org.ctx)).outstanding).toBe(0n);
  });
});

describe('contingent exposure', () => {
  it('sums guarantees that are still open on the date', async () => {
    const org = await newOrg(t);
    const api = t.core.api.accounting;
    const bank = await t.core.api.party.create(
      { kind: 'organization', displayName: 'Harbor Bank', roles: [{ role: 'bank', terms: {} }] },
      org.ctx,
    );
    const beneficiary = await customer(t, org.ctx, {}, 'Beneficiary');
    const issued = await api.createGuarantee(
      {
        direction: 'given',
        type: 'performance',
        issuingBankPartyId: bank.id,
        counterpartyPartyId: beneficiary.id,
        referenceNo: 'LG-9',
        amount: 50_000n,
        issueDate: '2026-01-15',
        expiryDate: '2026-06-01',
      },
      org.ctx,
    );
    const open = await api.contingentExposure({ asOf: '2026-03-01' }, org.ctx);
    expect(open.given).toBe(50_000n);
    expect(open.guarantees.map((row) => row.guaranteeId)).toEqual([issued.id]);
    await api.scanGuarantees({ asOf: '2026-06-01' }, org.ctx);
    const expired = await api.contingentExposure({ asOf: '2026-06-01' }, org.ctx);
    expect(expired.given).toBe(0n);
  });
});
