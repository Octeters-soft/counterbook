// SPDX-License-Identifier: MIT
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountAddress } from '../src/model.js';
import { guaranteeHistory, retentionReleaseSchedule } from '../src/schema.js';
import { customer, legs, eventLogs, setup, supplier, tradeOrg } from './helpers.js';
import type { Org, T } from './helpers.js';

let t: T;
beforeAll(async () => {
  t = await setup();
});
afterAll(async () => {
  await t.close();
});

const USD = 'USD';
const ASSET = 'USD/2';

function names(org: Org, extra: Record<string, string> = {}) {
  return {
    Bank: org.acct['1100'] ?? '',
    AR: org.acct['1200'] ?? '',
    AP: org.acct['2100'] ?? '',
    Revenue: org.acct['4100'] ?? '',
    Expense: org.acct['5100'] ?? '',
    RetentionRecv: org.acct['1300'] ?? '',
    RetentionPay: org.acct['2300'] ?? '',
    ...extra,
  };
}

async function balance(org: Org, accountId: string) {
  const row = await t.core.api.ledger.getBalance(
    { book: 'gl', account: accountAddress(accountId), asset: ASSET },
    org.ctx,
  );
  return row.posted;
}

async function employee(org: Org) {
  return t.core.api.party.create(
    { kind: 'person', displayName: 'Petty cashier', roles: [{ role: 'employee', terms: {} }] },
    org.ctx,
  );
}

async function bankParty(org: Org) {
  return t.core.api.party.create(
    {
      kind: 'organization',
      displayName: 'Harbor Bank',
      roles: [{ role: 'bank', terms: {} }],
    },
    org.ctx,
  );
}

describe('petty cash', () => {
  it('establishes, spends, replenishes, changes imprest and closes', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const custodian = await employee(org);
    const fund = await api.createPettyCashFund(
      {
        code: '1112',
        name: 'Site box',
        custodianPartyId: custodian.id,
        bankAccount: { code: '1100' },
        imprestAmount: 10_000n,
        date: '2026-03-01',
      },
      org.ctx,
    );
    expect(fund).toMatchObject({ status: 'active', imprestAmount: 10_000n });
    expect(await balance(org, fund.accountId)).toBe(10_000n);
    expect(await balance(org, org.acct['1100'] ?? '')).toBe(-10_000n);

    const spent = await api.postPettyCash(
      {
        fundId: fund.id,
        date: '2026-03-02',
        lines: [{ account: { code: '5100' }, amount: 4_000n }],
      },
      org.ctx,
    );
    expect(spent.number).toMatch(/^PC-FY26-/);
    expect(
      await legs(
        t,
        org.ctx,
        `accounting:pettyCash:${spent.documentId}:post`,
        names(org, { Fund: fund.accountId }),
      ),
    ).toEqual({
      'acct:Expense': 4_000n,
      'acct:Fund': -4_000n,
    });
    await expect(
      api.postPettyCash(
        {
          fundId: fund.id,
          date: '2026-03-03',
          lines: [{ account: { code: '5100' }, amount: 7_000n }],
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_BOUNDS_EXCEEDED' });
    expect(await balance(org, fund.accountId)).toBe(6_000n);

    expect(await api.replenishFund({ fundId: fund.id, date: '2026-03-04' }, org.ctx)).toMatchObject(
      {
        amount: 4_000n,
      },
    );
    expect(await balance(org, fund.accountId)).toBe(10_000n);
    expect(await balance(org, org.acct['1100'] ?? '')).toBe(-14_000n);

    const smaller = await api.changeImprest(
      { fundId: fund.id, imprestAmount: 6_000n, date: '2026-03-05' },
      org.ctx,
    );
    expect(smaller.imprestAmount).toBe(6_000n);
    expect(await balance(org, fund.accountId)).toBe(6_000n);

    const closed = await api.closeFund({ fundId: fund.id, date: '2026-03-06' }, org.ctx);
    expect(closed.status).toBe('closed');
    expect(await balance(org, fund.accountId)).toBe(0n);
    expect(await balance(org, org.acct['1100'] ?? '')).toBe(-4_000n);
    await expect(
      api.postPettyCash(
        { fundId: fund.id, date: '2026-03-07', lines: [{ account: { code: '5100' }, amount: 1n }] },
        org.ctx,
      ),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_PETTY_CASH_INVALID',
      params: { reason: 'closed' },
    });
  });
});

describe('retention and advances', () => {
  it('releases retention on both sides and refuses more than the outstanding balance', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c1 = await customer(t, org.ctx);
    const invoice = await api.createSalesInvoice(
      {
        partyId: c1.id,
        documentDate: '2026-02-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 1_000_000n }],
        retention: { percent: '10' },
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.salesInvoice', id: invoice.id }, org.ctx);
    const release = {
      id: '018f3b2e-7c31-7c31-8c31-7c318c3100cc',
      documentId: invoice.id,
      date: '2026-04-01',
    };
    const released = await api.releaseRetention(release, org.ctx);
    expect(released).toMatchObject({ amount: 100_000n, status: 'posted', number: 'RR-FY26-00001' });
    // A retry with the same id returns the release, though nothing is left to release.
    expect(await api.releaseRetention(release, org.ctx)).toEqual(released);
    expect(
      await legs(t, org.ctx, `accounting:retentionRelease:${released.documentId}:post`, {
        ...names(org),
        C1: c1.id,
        INV1: invoice.id,
        RR1: released.documentId,
      }),
    ).toEqual({
      'acct:AR:party:C1:dr:RR1': 100_000n,
      'acct:RetentionRecv:party:C1:dr:INV1': -100_000n,
    });
    await expect(
      api.releaseRetention({ documentId: invoice.id, amount: 1n, date: '2026-04-02' }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_RETENTION_INVALID', params: { reason: 'amount' } });

    const s1 = await supplier(t, org.ctx);
    const bill = await api.createPurchaseBill(
      {
        partyId: s1.id,
        documentDate: '2026-02-11',
        currency: USD,
        lines: [{ account: { code: '5100' }, amount: 200_000n }],
        retention: { percent: '10' },
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.purchaseBill', id: bill.id }, org.ctx);
    const purchase = await api.releaseRetention(
      { documentId: bill.id, date: '2026-04-03' },
      org.ctx,
    );
    expect(purchase.amount).toBe(20_000n);
    expect(
      await legs(t, org.ctx, `accounting:retentionRelease:${purchase.documentId}:post`, {
        ...names(org),
        S1: s1.id,
        B1: bill.id,
        RR2: purchase.documentId,
      }),
    ).toEqual({
      'acct:RetentionPay:party:S1:cr:B1': 20_000n,
      'acct:AP:party:S1:cr:RR2': -20_000n,
    });
  });

  it('schedules releases and proposes advance recoveries from a plan', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c1 = await customer(t, org.ctx);
    const invoice = await api.createSalesInvoice(
      {
        partyId: c1.id,
        documentDate: '2026-02-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 500_000n }],
        retention: { percent: '10' },
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.salesInvoice', id: invoice.id }, org.ctx);
    const scheduled = await api.setRetentionSchedule(
      {
        documentId: invoice.id,
        lines: [
          { dueDate: '2026-05-01', percent: '60' },
          { milestone: 'handover', percent: '40' },
        ],
      },
      org.ctx,
    );
    expect(scheduled.lines).toBe(2);
    const [first] = await t.db
      .select()
      .from(retentionReleaseSchedule)
      .where(eq(retentionReleaseSchedule.documentId, invoice.id))
      .orderBy(retentionReleaseSchedule.lineNo);
    if (!first) throw new Error('schedule line missing');
    const part = await api.releaseRetention(
      { documentId: invoice.id, date: '2026-05-01', scheduleLineId: first.id },
      org.ctx,
    );
    expect(part.amount).toBe(30_000n);
    await expect(
      api.setRetentionSchedule(
        { documentId: invoice.id, lines: [{ dueDate: '2026-06-01', amount: 20_000n }] },
        org.ctx,
      ),
    ).rejects.toMatchObject({
      code: 'ACCOUNTING_RETENTION_INVALID',
      params: { reason: 'already_released' },
    });

    const planned = await api.createPayment(
      {
        direction: 'in',
        partyId: c1.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 100_000n,
        postingDate: '2026-02-01',
        currency: USD,
        purpose: 'advance',
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.receipt', id: planned.id }, org.ctx);
    await api.setAdvancePaymentSchedule(
      { paymentId: planned.id, percentOfDocument: '40' },
      org.ctx,
    );
    const bare = await api.createPayment(
      {
        direction: 'in',
        partyId: c1.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 50_000n,
        postingDate: '2026-02-02',
        currency: USD,
        purpose: 'advance',
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.receipt', id: bare.id }, org.ctx);
    const dated = await api.createPayment(
      {
        direction: 'in',
        partyId: c1.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 40_000n,
        postingDate: '2026-02-03',
        currency: USD,
        purpose: 'advance',
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.receipt', id: dated.id }, org.ctx);
    await api.setAdvancePaymentSchedule(
      {
        paymentId: dated.id,
        schedule: [
          { dueDate: '2026-01-15', amount: 15_000n },
          { dueDate: '2026-08-01', amount: 20_000n },
        ],
      },
      org.ctx,
    );
    const draft = await api.createSalesInvoice(
      {
        partyId: c1.id,
        documentDate: '2026-03-01',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 200_000n }],
      },
      org.ctx,
    );
    const proposed = await api.proposeAdvanceRecoveries({ documentId: draft.id }, org.ctx);
    expect(proposed.recoveries).toEqual([
      { paymentId: planned.id, amount: 80_000n },
      { paymentId: dated.id, amount: 15_000n },
    ]);
    const stored = await api.getDocument(
      { documentType: 'accounting.salesInvoice', id: draft.id },
      org.ctx,
    );
    expect(stored).toMatchObject({
      status: 'draft',
      advanceRecoveries: [
        { paymentId: planned.id, amount: 80_000n },
        { paymentId: dated.id, amount: 15_000n },
      ],
    });
  });
});

describe('guarantees', () => {
  it('posts margin, alerts once, expires, renews, invokes and releases', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const bank = await bankParty(org);
    const beneficiary = await customer(t, org.ctx, {}, 'Beneficiary');
    const margin = await api.createAccount(
      { code: '1600', name: 'Guarantee margin', type: 'asset', subtype: 'cash' },
      org.ctx,
    );
    const invocation = await api.createAccount(
      { code: '5500', name: 'Guarantee calls', type: 'expense', subtype: 'expense' },
      org.ctx,
    );
    await api.setDefaultAccount({ key: 'guarantee.margin', accountId: margin.id }, org.ctx);
    await api.setDefaultAccount({ key: 'guarantee.invocation', accountId: invocation.id }, org.ctx);
    const issued = await api.createGuarantee(
      {
        direction: 'given',
        type: 'performance',
        issuingBankPartyId: bank.id,
        counterpartyPartyId: beneficiary.id,
        referenceNo: 'LG-1',
        amount: 100_000n,
        marginAmount: 10_000n,
        bankAccount: { code: '1100' },
        issueDate: '2026-01-15',
        expiryDate: '2026-06-01',
        alertDaysBefore: [30, 7],
      },
      org.ctx,
    );
    expect(issued.status).toBe('active');
    const label = {
      ...names(org),
      Margin: margin.id,
      Call: invocation.id,
    };
    expect(
      await legs(t, org.ctx, `accounting:guarantee:${issued.id}:deposit:2026-01-15:10000`, label),
    ).toEqual({ 'acct:Margin': 10_000n, 'acct:Bank': -10_000n });

    const orgId = org.ctx.organizationId ?? '';
    expect(await api.scanGuarantees({ asOf: '2026-04-01' }, org.ctx)).toEqual({
      expiring: [],
      expired: [],
    });
    expect((await api.scanGuarantees({ asOf: '2026-05-02' }, org.ctx)).expiring).toEqual([
      issued.id,
    ]);
    expect((await api.scanGuarantees({ asOf: '2026-05-02' }, org.ctx)).expiring).toEqual([]);
    expect((await api.scanGuarantees({ asOf: '2026-05-25' }, org.ctx)).expiring).toEqual([
      issued.id,
    ]);
    expect(await api.scanGuarantees({ asOf: '2026-06-01' }, org.ctx)).toEqual({
      expiring: [],
      expired: [issued.id],
    });
    const events = await eventLogs(t, orgId, 'accounting.guarantee.');
    expect(events.map((e) => e.type)).toEqual([
      'accounting.guarantee.expiring',
      'accounting.guarantee.expiring',
      'accounting.guarantee.expired',
    ]);
    expect(events[0]?.payload).toMatchObject({ guaranteeId: issued.id, threshold: '30' });
    expect(events[1]?.payload).toMatchObject({ threshold: '7' });

    const renewed = await api.renewGuarantee(
      {
        guaranteeId: issued.id,
        date: '2026-06-02',
        expiryDate: '2026-09-01',
        amount: 120_000n,
        marginAmount: 15_000n,
      },
      org.ctx,
    );
    expect(renewed).toMatchObject({ status: 'active', amount: 120_000n, marginAmount: 15_000n });
    expect(
      await legs(t, org.ctx, `accounting:guarantee:${issued.id}:deposit:2026-06-02:5000`, label),
    ).toEqual({ 'acct:Margin': 5_000n, 'acct:Bank': -5_000n });
    const released = await api.releaseGuarantee(
      { guaranteeId: issued.id, date: '2026-07-01' },
      org.ctx,
    );
    expect(released.status).toBe('released');
    expect(
      await legs(t, org.ctx, `accounting:guarantee:${issued.id}:refund:2026-07-01:15000`, label),
    ).toEqual({ 'acct:Bank': 15_000n, 'acct:Margin': -15_000n });

    const callable = await api.createGuarantee(
      {
        direction: 'given',
        type: 'bid',
        issuingBankPartyId: bank.id,
        counterpartyPartyId: beneficiary.id,
        referenceNo: 'LG-2',
        amount: 100_000n,
        marginAmount: 10_000n,
        bankAccount: { code: '1100' },
        issueDate: '2026-02-01',
        expiryDate: '2026-08-01',
      },
      org.ctx,
    );
    const invoked = await api.invokeGuarantee(
      { guaranteeId: callable.id, date: '2026-03-01' },
      org.ctx,
    );
    expect(invoked).toMatchObject({ status: 'invoked', marginAmount: 0n });
    expect(await legs(t, org.ctx, `accounting:guarantee:${callable.id}:invoke`, label)).toEqual({
      'acct:Call': 100_000n,
      'acct:Margin': -10_000n,
      'acct:Bank': -90_000n,
    });
    await expect(
      api.cancelGuarantee({ guaranteeId: callable.id, date: '2026-03-02' }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_GUARANTEE_INVALID' });

    const held = await api.createGuarantee(
      {
        direction: 'received',
        type: 'bid',
        issuingBankPartyId: bank.id,
        counterpartyPartyId: beneficiary.id,
        referenceNo: 'LG-3',
        amount: 50_000n,
        bankAccount: { code: '1100' },
        issueDate: '2026-02-01',
        expiryDate: '2026-08-01',
      },
      org.ctx,
    );
    await api.invokeGuarantee({ guaranteeId: held.id, date: '2026-03-01' }, org.ctx);
    expect(await legs(t, org.ctx, `accounting:guarantee:${held.id}:invoke`, label)).toEqual({
      'acct:Bank': 50_000n,
      'acct:Call': -50_000n,
    });

    await expect(
      t.db
        .update(guaranteeHistory)
        .set({ note: 'changed' })
        .where(eq(guaranteeHistory.guaranteeId, issued.id)),
    ).rejects.toSatisfy((error: unknown) => {
      const cause = error instanceof Error ? error.cause : undefined;
      const message = `${error instanceof Error ? error.message : ''} ${cause instanceof Error ? cause.message : ''}`;
      return /guarantee_history is append-only/.test(message);
    });
  });
});
