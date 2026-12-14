// SPDX-License-Identifier: MIT
import { uuidv7 } from '@counterbook/core';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { invoice, invoiceLine, payment, settlement } from '../src/schema.js';
import { clerk, customer, legs, eventLogs, setup, supplier, tradeOrg } from './helpers.js';
import type { Org, T } from './helpers.js';

let t: T;
beforeAll(async () => {
  t = await setup({ poolSize: 25 });
});
afterAll(async () => {
  await t.close();
});

const USD = 'USD';
const P = { project: 'P' };

async function withProject(org: Org) {
  const api = t.core.api.accounting;
  await api.defineDimension({ key: 'project', label: 'Project' }, org.ctx);
  await api.upsertDimensionValue({ key: 'project', code: 'P', label: 'Tower' }, org.ctx);
}

function names(org: Org, extra: Record<string, string>): Record<string, string> {
  return {
    Bank: org.acct['1100'] ?? '',
    AR: org.acct['1200'] ?? '',
    AP: org.acct['2100'] ?? '',
    Revenue: org.acct['4100'] ?? '',
    Expense: org.acct['5100'] ?? '',
    OutputTax: org.acct['2200'] ?? '',
    InputTax: org.acct['1250'] ?? '',
    RetentionRecv: org.acct['1300'] ?? '',
    CustAdvances: org.acct['2400'] ?? '',
    WithholdingPayable: org.acct['2250'] ?? '',
    WithholdingRecv: org.acct['1260'] ?? '',
    ChequesIssued: org.acct['2150'] ?? '',
    ChequesInHand: org.acct['1120'] ?? '',
    BadDebts: org.acct['5400'] ?? '',
    ...extra,
  };
}

describe('worked postings', () => {
  it('posts examples (a), (b), (c), (e), (f), (g) and (h) exactly', async () => {
    const org = await tradeOrg(t, { taxProviderId: 'test-tax', withholdingProviderId: 'test-wh' });
    await withProject(org);
    const api = t.core.api.accounting;
    const c1 = await customer(t, org.ctx, { paymentTermsDays: 30 }, 'C1');
    const s1 = await supplier(t, org.ctx, { paymentTermsDays: 15 }, 'S1');
    const submit = (documentType: string, id: string) =>
      api.submitDocument({ documentType: documentType as 'accounting.receipt', id }, org.ctx);

    const r0 = await api.createPayment(
      {
        direction: 'in',
        partyId: c1.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 500_000n,
        postingDate: '2026-02-01',
        currency: USD,
        purpose: 'advance',
        dimensions: P,
      },
      org.ctx,
    );
    expect(r0).toMatchObject({ documentType: 'accounting.receipt', status: 'draft', number: null });
    expect(await submit('accounting.receipt', r0.id)).toMatchObject({
      status: 'posted',
      number: 'RV-FY26-00001',
    });
    const n = (extra: Record<string, string>) => names(org, { C1: c1.id, S1: s1.id, ...extra });
    expect(await legs(t, org.ctx, `accounting:receipt:${r0.id}:post`, n({ R0: r0.id }))).toEqual({
      'acct:Bank': 500_000n,
      'acct:CustAdvances:party:C1:cr:R0': -500_000n,
    });

    const inv1 = await api.createSalesInvoice(
      {
        partyId: c1.id,
        documentDate: '2026-02-10',
        currency: USD,
        dimensions: P,
        lines: [{ account: { code: '4100' }, amount: 1_000_000n, taxCategory: 'standard' }],
        retention: { percent: '10' },
        advanceRecoveries: [{ paymentId: r0.id, amount: 200_000n }],
      },
      org.ctx,
    );
    expect(inv1).toMatchObject({
      dueDate: '2026-03-12',
      totals: {
        net: 1_000_000n,
        tax: 150_000n,
        gross: 1_150_000n,
        retention: 100_000n,
        advanceRecovered: 200_000n,
        receivable: 850_000n,
      },
      taxLines: [{ code: 'VAT15', amount: 150_000n }],
    });
    expect(await submit('accounting.salesInvoice', inv1.id)).toMatchObject({
      status: 'submitted',
      holdReason: 'large',
      number: 'SI-FY26-00001',
    });
    expect(
      await api.resumeSubmission(
        { documentType: 'accounting.salesInvoice', id: inv1.id, outcome: 'approved' },
        org.ctx,
      ),
    ).toMatchObject({ status: 'posted' });
    const names1 = n({ R0: r0.id, INV1: inv1.id });
    expect(await legs(t, org.ctx, `accounting:salesInvoice:${inv1.id}:post`, names1)).toEqual({
      'acct:AR:party:C1:dr:INV1': 850_000n,
      'acct:RetentionRecv:party:C1:dr:INV1': 100_000n,
      'acct:CustAdvances:party:C1:cr:R0': 200_000n,
      'acct:Revenue': -1_000_000n,
      'acct:OutputTax': -150_000n,
    });

    const r1 = await api.createPayment(
      {
        direction: 'in',
        partyId: c1.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 500_000n,
        postingDate: '2026-02-20',
        currency: USD,
        dimensions: P,
        allocations: [{ documentId: inv1.id, amount: 500_000n }],
      },
      org.ctx,
    );
    await submit('accounting.receipt', r1.id);
    expect(await legs(t, org.ctx, `accounting:receipt:${r1.id}:post`, names1)).toEqual({
      'acct:Bank': 500_000n,
      'acct:AR:party:C1:dr:INV1': -500_000n,
    });
    expect(await api.documentOutstanding({ documentId: inv1.id }, org.ctx)).toMatchObject({
      outstanding: 350_000n,
      original: 850_000n,
      retention: { outstanding: 100_000n },
    });

    const cn1 = await api.createCreditNote(
      {
        side: 'sales',
        partyId: c1.id,
        documentDate: '2026-02-25',
        currency: USD,
        dimensions: P,
        originalDocumentId: inv1.id,
        lines: [{ account: { code: '4100' }, amount: 100_000n, taxCategory: 'standard' }],
      },
      org.ctx,
    );
    expect(await submit('accounting.salesCreditNote', cn1.id)).toMatchObject({
      number: 'SCN-FY26-00001',
    });
    const names2 = n({ INV1: inv1.id, CN1: cn1.id });
    expect(await legs(t, org.ctx, `accounting:salesCreditNote:${cn1.id}:post`, names2)).toEqual({
      'acct:Revenue': 100_000n,
      'acct:OutputTax': 15_000n,
      'acct:AR:party:C1:cr:CN1': -115_000n,
    });
    const applied = await api.allocate(
      {
        from: { documentId: cn1.id },
        to: { documentId: inv1.id },
        amount: 115_000n,
        date: '2026-02-25',
      },
      org.ctx,
    );
    expect(await legs(t, org.ctx, `accounting:allocation:${applied.id}`, names2)).toEqual({
      'acct:AR:party:C1:cr:CN1': 115_000n,
      'acct:AR:party:C1:dr:INV1': -115_000n,
    });
    expect((await api.documentOutstanding({ documentId: inv1.id }, org.ctx)).outstanding).toBe(
      235_000n,
    );

    const b1 = await api.createPurchaseBill(
      {
        partyId: s1.id,
        documentDate: '2026-02-05',
        currency: USD,
        lines: [
          {
            account: { code: '5100' },
            amount: 200_000n,
            taxCategory: 'standard',
            dimensions: P,
          },
        ],
      },
      org.ctx,
    );
    expect(b1).toMatchObject({ dueDate: '2026-02-20', withholdingLines: [] });
    await submit('accounting.purchaseBill', b1.id);
    const names3 = n({ B1: b1.id });
    expect(await legs(t, org.ctx, `accounting:purchaseBill:${b1.id}:post`, names3)).toEqual({
      'acct:Expense': 200_000n,
      'acct:InputTax': 30_000n,
      'acct:AP:party:S1:cr:B1': -230_000n,
    });

    const p1 = await api.createPayment(
      {
        direction: 'out',
        partyId: s1.id,
        method: 'cheque',
        chequeNumber: 'CHQ1',
        account: { code: '1100' },
        amount: 220_000n,
        postingDate: '2026-02-28',
        currency: USD,
        allocations: [{ documentId: b1.id, amount: 230_000n }],
      },
      org.ctx,
    );
    expect(p1).toMatchObject({
      documentType: 'accounting.payment',
      withholdingLines: [{ code: 'WHT5', amount: 10_000n, documentId: b1.id }],
      totals: { allocated: 230_000n, withholding: 10_000n, remainder: 0n },
    });
    expect(await submit('accounting.payment', p1.id)).toMatchObject({ number: 'PV-FY26-00001' });
    expect(await legs(t, org.ctx, `accounting:payment:${p1.id}:post`, names3)).toEqual({
      'acct:AP:party:S1:cr:B1': 230_000n,
      'acct:WithholdingPayable': -10_000n,
      'acct:ChequesIssued': -220_000n,
    });

    const r2 = await api.createPayment(
      {
        direction: 'in',
        partyId: c1.id,
        method: 'cash',
        account: { code: '1100' },
        amount: 40_000n,
        postingDate: '2026-03-01',
        currency: USD,
        dimensions: P,
      },
      org.ctx,
    );
    await submit('accounting.receipt', r2.id);
    const inv2 = await api.createSalesInvoice(
      {
        partyId: c1.id,
        documentDate: '2026-03-02',
        currency: USD,
        dimensions: P,
        lines: [{ account: { code: '4100' }, amount: 100_000n }],
      },
      org.ctx,
    );
    await submit('accounting.salesInvoice', inv2.id);
    const names4 = n({ INV2: inv2.id });
    expect(await legs(t, org.ctx, `accounting:receipt:${r2.id}:post`, names4)).toEqual({
      'acct:Bank': 40_000n,
      'acct:AR:party:C1': -40_000n,
    });
    const later = await api.allocate(
      {
        from: { partyAccount: { partyId: c1.id, account: { mapping: 'ar.default' } } },
        to: { documentId: inv2.id },
        amount: 40_000n,
        date: '2026-03-03',
        dimensions: P,
      },
      org.ctx,
    );
    expect(later).toMatchObject({
      from: { documentId: null },
      to: { documentId: inv2.id },
      reversed: false,
    });
    expect(await legs(t, org.ctx, `accounting:allocation:${later.id}`, names4)).toEqual({
      'acct:AR:party:C1': 40_000n,
      'acct:AR:party:C1:dr:INV2': -40_000n,
    });
    await expect(
      api.allocate(
        {
          from: { partyAccount: { partyId: c1.id, account: { mapping: 'ar.default' } } },
          to: { documentId: inv2.id },
          amount: 1n,
          date: '2026-03-03',
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_OVER_ALLOCATION' });

    const tb = await api.trialBalance({ asOf: '2026-12-31' }, org.ctx);
    expect(tb.totals.debit).toBe(tb.totals.credit);
    const ageing = await api.ageing(
      { side: 'receivable', asOf: '2026-03-31', buckets: [0, 30, 60] },
      org.ctx,
    );
    expect(ageing.labels).toEqual(['current', '0-29', '30-59', '60+']);
    expect(ageing.totals).toEqual({
      buckets: [60_000n, 235_000n, 0n, 0n],
      unapplied: 0n,
      retention: 100_000n,
      advance: -300_000n,
      total: 95_000n,
    });
    const control = await t.core.api.ledger.balances(
      { book: 'gl', accountPrefix: 'acct:', asset: 'USD/2', asOf: '2026-03-31' },
      org.ctx,
    );
    const customerAccounts = ['1200', '1300', '2400'].map(
      (c) => `acct:${org.acct[c] ?? ''}:party:`,
    );
    expect(
      control
        .filter((b) => customerAccounts.some((p) => b.account.startsWith(p)))
        .reduce((s, b) => s + b.posted, 0n),
    ).toBe(ageing.totals.total);
    const payables = await api.ageing(
      { side: 'payable', asOf: '2026-03-31', buckets: [0, 30] },
      org.ctx,
    );
    expect(payables.totals.total).toBe(0n);
    expect(payables.items).toEqual([]);
  });
});

describe('trade documents', () => {
  it('numbers each kind in its own series, keeps drafts editable and refuses edits after posting', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, org.ctx);
    const id = uuidv7();
    const input = {
      id,
      partyId: c.id,
      documentDate: '2026-01-10',
      currency: USD,
      lines: [
        {
          account: { code: '4100' },
          description: 'Widgets',
          quantity: '3',
          unitPrice: '333.335',
          discount: 1n,
        },
      ],
    };
    const draft = await api.createSalesInvoice(input, org.ctx);
    expect(draft).toMatchObject({
      status: 'draft',
      number: null,
      dueDate: '2026-01-10',
      lines: [{ amount: 999n, quantity: '3', unitPrice: '333.335', discount: 1n }],
      totals: { net: 999n, receivable: 999n },
    });
    expect(await api.createSalesInvoice(input, org.ctx)).toMatchObject({ id });
    await expect(
      api.createSalesInvoice({ ...input, description: 'other' }, org.ctx),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const edited = await api.updateDraft(
      {
        documentType: 'accounting.salesInvoice',
        id,
        lines: [{ account: { code: '4100' }, amount: 1_000n }],
        dueDate: '2026-02-01',
      },
      org.ctx,
    );
    expect(edited).toMatchObject({ dueDate: '2026-02-01', totals: { gross: 1_000n } });
    await expect(
      api.updateDraft({ documentType: 'accounting.purchaseBill', id, description: 'x' }, org.ctx),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const posted = await api.submitDocument(
      { documentType: 'accounting.salesInvoice', id },
      org.ctx,
    );
    expect(posted).toMatchObject({ status: 'posted', number: 'SI-FY26-00001' });
    await expect(
      api.updateDraft({ documentType: 'accounting.salesInvoice', id, description: 'x' }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_INVALID_STATE' });
    await expect(
      t.db.update(invoice).set({ description: 'tamper' }).where(eq(invoice.id, id)),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
    await expect(
      t.db.delete(invoiceLine).where(eq(invoiceLine.documentId, id)),
    ).rejects.toMatchObject({ cause: { code: '55000' } });

    const sdn = await api.createDebitNote(
      {
        side: 'sales',
        partyId: c.id,
        documentDate: '2026-01-12',
        currency: USD,
        lines: [{ account: { code: '4200' }, amount: 50n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.salesDebitNote', id: sdn.id }, org.ctx);
    const s = await supplier(t, org.ctx);
    const bill = await api.createPurchaseBill(
      {
        partyId: s.id,
        documentDate: '2026-01-12',
        currency: USD,
        lines: [{ account: { code: '5100' }, amount: 700n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.purchaseBill', id: bill.id }, org.ctx);
    const pdn = await api.createDebitNote(
      {
        side: 'purchase',
        partyId: s.id,
        documentDate: '2026-01-13',
        currency: USD,
        lines: [{ account: { code: '5100' }, amount: 100n }],
      },
      org.ctx,
    );
    const pdnPosted = await api.submitDocument(
      { documentType: 'accounting.purchaseDebitNote', id: pdn.id },
      org.ctx,
    );
    expect(pdnPosted).toMatchObject({ number: 'PDN-FY26-00001' });
    const n = names(org, { S: s.id, PDN: pdn.id, C: c.id, SDN: sdn.id });
    expect(await legs(t, org.ctx, `accounting:purchaseDebitNote:${pdn.id}:post`, n)).toEqual({
      'acct:AP:party:S:dr:PDN': 100n,
      'acct:Expense': -100n,
    });
    expect(await legs(t, org.ctx, `accounting:salesDebitNote:${sdn.id}:post`, n)).toEqual({
      'acct:AR:party:C:dr:SDN': 50n,
      [`acct:${org.acct['4200'] ?? ''}`]: -50n,
    });
    await api.allocate(
      {
        from: { documentId: pdn.id },
        to: { documentId: bill.id },
        amount: 100n,
        date: '2026-01-13',
      },
      org.ctx,
    );
    expect((await api.documentOutstanding({ documentId: bill.id }, org.ctx)).outstanding).toBe(
      600n,
    );

    const list = await api.listDocuments({ partyId: s.id }, org.ctx);
    expect(list.items.map((d) => d.documentType)).toEqual([
      'accounting.purchaseDebitNote',
      'accounting.purchaseBill',
    ]);
    const all = await api.listDocuments({ status: 'posted', limit: 2 }, org.ctx);
    expect(all.items).toHaveLength(2);
    expect(all.next).toBe(all.items[1]?.id);
    const rest = await api.listDocuments(
      { status: 'posted', limit: 10, before: all.next ?? undefined },
      org.ctx,
    );
    expect(rest.items.map((d) => d.number)).toEqual(['SDN-FY26-00001', 'SI-FY26-00001']);
    const fetched = await api.getDocument(
      { documentType: 'accounting.purchaseBill', id: bill.id },
      org.ctx,
    );
    expect(fetched).toMatchObject({ number: 'PB-FY26-00001', partyId: s.id });
  });

  it('lists documents by dimensions, on the header or on any line', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    await api.defineDimension({ key: 'project', label: 'Project' }, org.ctx);
    for (const code of ['P', 'Q']) {
      await api.upsertDimensionValue({ key: 'project', code, label: code }, org.ctx);
    }
    const s = await supplier(t, org.ctx);
    const bill = async (extra: {
      dimensions?: Record<string, string>;
      lineDimensions?: Record<string, string>;
    }) => {
      const created = await api.createPurchaseBill(
        {
          partyId: s.id,
          documentDate: '2026-01-12',
          currency: USD,
          ...(extra.dimensions ? { dimensions: extra.dimensions } : {}),
          lines: [
            {
              account: { code: '5100' },
              amount: 100n,
              ...(extra.lineDimensions ? { dimensions: extra.lineDimensions } : {}),
            },
          ],
        },
        org.ctx,
      );
      return created.id;
    };
    const onHeader = await bill({ dimensions: { project: 'P' } });
    const onLine = await bill({ lineDimensions: { project: 'P' } });
    const other = await bill({ dimensions: { project: 'Q' } });
    // The line wins over the header, as it does when the document posts.
    const overridden = await bill({
      dimensions: { project: 'Q' },
      lineDimensions: { project: 'P' },
    });
    const none = await bill({});
    const ids = async (dimensions: Record<string, string>) =>
      (await api.listDocuments({ dimensions }, org.ctx)).items.map((d) => d.id).sort();
    expect(await ids({ project: 'P' })).toEqual([onHeader, onLine, overridden].sort());
    expect(await ids({ project: 'Q' })).toEqual([other].sort());
    expect(await ids({ project: 'R' })).toEqual([]);
    expect((await api.listDocuments({}, org.ctx)).items).toHaveLength(5);
    expect(
      (await api.listDocuments({ dimensions: { project: 'P' }, limit: 2 }, org.ctx)).items,
    ).toHaveLength(2);
    expect(none).toBeTruthy();

    // A payment carries its dimensions on the header.
    const paid = await api.createPayment(
      {
        direction: 'out',
        partyId: s.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 10n,
        postingDate: '2026-02-01',
        currency: USD,
        purpose: 'advance',
        dimensions: { project: 'Q' },
      },
      org.ctx,
    );
    expect(await ids({ project: 'Q' })).toEqual([other, paid.id].sort());
    expect(await ids({ project: 'P' })).not.toContain(paid.id);
  });

  it('checks parties, accounts, currency and permissions', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const s = await supplier(t, org.ctx);
    const c = await customer(t, org.ctx);
    const base = {
      partyId: c.id,
      documentDate: '2026-01-10',
      currency: USD,
      lines: [{ account: { code: '4100' }, amount: 100n }],
    };
    await expect(api.createSalesInvoice({ ...base, partyId: s.id }, org.ctx)).rejects.toMatchObject(
      { code: 'ACCOUNTING_PARTY_ROLE_MISSING' },
    );
    await expect(
      api.createSalesInvoice({ ...base, currency: 'EUR' }, org.ctx),
    ).rejects.toMatchObject({ code: 'CURRENCY_NOT_SUPPORTED' });
    await expect(
      api.createSalesInvoice({ ...base, controlAccount: { code: '2100' } }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_SUBTYPE_NOT_ALLOWED' });
    await expect(
      api.createSalesInvoice(
        { ...base, lines: [{ account: { code: '4100' }, amount: 100n, taxCategory: 'standard' }] },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_TAX_PROVIDER_MISSING' });
    const clerkCtx = clerk(org.ctx);
    const draft = await api.createSalesInvoice(base, clerkCtx);
    await expect(
      api.cancelDocument({ documentType: 'accounting.salesInvoice', id: draft.id }, clerkCtx),
    ).resolves.toMatchObject({ status: 'cancelled' });
    const billInput = {
      partyId: s.id,
      documentDate: '2026-01-10',
      currency: USD,
      lines: [{ account: { code: '5100' }, amount: 100n }],
    };
    await expect(api.createPurchaseBill(billInput, clerkCtx)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      api.createDebitNote({ ...billInput, side: 'purchase' }, clerkCtx),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const bill = await api.createPurchaseBill(billInput, org.ctx);
    await expect(
      api.cancelDocument({ documentType: 'accounting.purchaseBill', id: bill.id }, clerkCtx),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      api.updateDraft(
        { documentType: 'accounting.purchaseBill', id: bill.id, description: 'x' },
        clerkCtx,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('stores manual tax lines without a provider and rejects them with one', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, org.ctx);
    const inv = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 1_000n }],
        taxLines: [
          {
            code: 'GST',
            rate: '7',
            base: 1_000n,
            amount: 70n,
            account: { code: '2200' },
            lineNo: 1,
          },
        ],
      },
      org.ctx,
    );
    expect(inv).toMatchObject({
      totals: { net: 1_000n, tax: 70n, gross: 1_070n },
      taxLines: [{ code: 'GST', manual: true, amount: 70n }],
      taxProviderId: null,
    });
    await api.setup(
      {
        functionalCurrency: 'USD',
        currencyPrecision: 2,
        timezone: 'UTC',
        fiscalYearStart: { month: 1, day: 1 },
        creditLimitPolicy: 'off',
        taxProviderId: 'test-tax',
      },
      org.ctx,
    );
    await expect(
      api.submitDocument({ documentType: 'accounting.salesInvoice', id: inv.id }, org.ctx),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const dropped = await api.updateDraft(
      { documentType: 'accounting.salesInvoice', id: inv.id, taxLines: [] },
      org.ctx,
    );
    expect(dropped).toMatchObject({ taxLines: [], taxProviderId: 'test-tax' });
    await expect(
      api.setup(
        {
          functionalCurrency: 'USD',
          currencyPrecision: 2,
          timezone: 'UTC',
          fiscalYearStart: { month: 1, day: 1 },
          creditLimitPolicy: 'off',
          taxProviderId: 'nope',
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_TAX_PROVIDER_MISSING' });
    const providers = await api.listTaxProviders({}, org.ctx);
    expect(providers.tax.map((p) => p.id)).toEqual(['test-tax']);
    expect(providers.withholding.map((p) => p.id)).toEqual(['test-wh']);
  });

  it('recomputes provider taxes at submit when the settings changed, handles inclusive prices and blocked input tax', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, org.ctx);
    const s = await supplier(t, org.ctx);
    const inv = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 1_000n }],
      },
      org.ctx,
    );
    expect(inv.totals.tax).toBe(0n);
    await api.setup(
      {
        functionalCurrency: 'USD',
        currencyPrecision: 2,
        timezone: 'UTC',
        fiscalYearStart: { month: 1, day: 1 },
        creditLimitPolicy: 'off',
        taxProviderId: 'test-tax',
        withholdingProviderId: 'test-wh',
      },
      org.ctx,
    );
    const inclusive = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        pricesIncludeTax: true,
        lines: [{ account: { code: '4100' }, amount: 1_150n, taxCategory: 'service' }],
      },
      org.ctx,
    );
    expect(inclusive).toMatchObject({
      taxProviderId: 'test-tax',
      taxProviderVersion: 'test-tax/1',
      taxLines: [{ amount: 150n, base: 1_000n, inclusive: true }],
      withholdingLines: [{ code: 'WHT2', amount: 23n }],
      totals: { net: 1_000n, tax: 150n, gross: 1_150n, withholding: 23n, receivable: 1_127n },
    });
    await api.submitDocument(
      { documentType: 'accounting.salesInvoice', id: inclusive.id },
      org.ctx,
    );
    const n = names(org, { C: c.id, I: inclusive.id, S: s.id });
    expect(await legs(t, org.ctx, `accounting:salesInvoice:${inclusive.id}:post`, n)).toEqual({
      'acct:Revenue': -1_000n,
      'acct:OutputTax': -150n,
      'acct:WithholdingRecv': 23n,
      'acct:AR:party:C:dr:I': 1_127n,
    });
    const bill = await api.createPurchaseBill(
      {
        partyId: s.id,
        documentDate: '2026-01-11',
        currency: USD,
        lines: [
          { account: { code: '5100' }, amount: 1_000n, taxCategory: 'blocked' },
          { account: { code: '5200' }, amount: 2_000n, taxCategory: 'standard' },
        ],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.purchaseBill', id: bill.id }, org.ctx);
    const nb = names(org, { S: s.id, B: bill.id, Salaries: org.acct['5200'] ?? '' });
    expect(await legs(t, org.ctx, `accounting:purchaseBill:${bill.id}:post`, nb)).toEqual({
      'acct:Expense': 1_150n,
      'acct:Salaries': 2_000n,
      'acct:InputTax': 300n,
      'acct:AP:party:S:cr:B': -3_450n,
    });
    const submitted = await api.submitDocument(
      { documentType: 'accounting.salesInvoice', id: inv.id },
      org.ctx,
    );
    expect(submitted).toMatchObject({
      status: 'posted',
      taxProviderId: 'test-tax',
      totals: { tax: 0n },
    });
  });

  it('holds documents through submission checks and lets hooks veto submission', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, org.ctx);
    const big = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 2_000_000n }],
      },
      org.ctx,
    );
    const held = await api.submitDocument(
      { documentType: 'accounting.salesInvoice', id: big.id },
      org.ctx,
    );
    expect(held).toMatchObject({ status: 'submitted', holdReason: 'large' });
    const approved = await api.resumeSubmission(
      { documentType: 'accounting.salesInvoice', id: big.id, outcome: 'approved' },
      org.ctx,
    );
    expect(approved).toMatchObject({ status: 'posted', holdReason: null });
    const vetoed = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        description: 'VETO',
        lines: [{ account: { code: '4100' }, amount: 10n }],
      },
      org.ctx,
    );
    await expect(
      api.submitDocument({ documentType: 'accounting.salesInvoice', id: vetoed.id }, org.ctx),
    ).rejects.toMatchObject({ code: 'TEST_SUBMIT_VETOED' });
  });
});

describe('credit limit', () => {
  async function invoice(org: Org, partyId: string, amount: bigint, ctx = org.ctx) {
    const api = t.core.api.accounting;
    const d = await api.createSalesInvoice(
      {
        partyId,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount }],
      },
      ctx,
    );
    return api.submitDocument({ documentType: 'accounting.salesInvoice', id: d.id }, ctx);
  }

  it('blocks beyond the limit unless overridden, and warns under warn', async () => {
    const org = await tradeOrg(t, { creditLimitPolicy: 'block' });
    const c = await customer(t, org.ctx, { creditLimit: '100000' });
    await invoice(org, c.id, 80_000n, clerk(org.ctx));
    await expect(invoice(org, c.id, 30_000n, clerk(org.ctx))).rejects.toMatchObject({
      code: 'ACCOUNTING_CREDIT_LIMIT_EXCEEDED',
      params: { partyId: c.id, limit: '100000', exposure: '110000' },
    });
    expect(await invoice(org, c.id, 30_000n)).toMatchObject({ status: 'posted' });
    const unlimited = await customer(t, org.ctx);
    expect(await invoice(org, unlimited.id, 5_000_00n, clerk(org.ctx))).toMatchObject({
      status: 'posted',
    });

    const warn = await tradeOrg(t, { creditLimitPolicy: 'warn' });
    const w = await customer(t, warn.ctx, { creditLimit: '100' });
    expect(await invoice(warn, w.id, 150n, clerk(warn.ctx))).toMatchObject({ status: 'posted' });
    const exceeded = await eventLogs(t, warn.ctx.organizationId!, 'accounting.creditLimit');
    expect(exceeded.map((e) => e.payload)).toEqual([
      expect.objectContaining({ partyId: w.id, limit: '100', exposure: '150', overridden: false }),
    ]);
    const overridden = await eventLogs(t, org.ctx.organizationId!, 'accounting.creditLimit');
    expect(overridden.map((e) => e.payload)).toEqual([
      expect.objectContaining({ exposure: '110000', overridden: true }),
    ]);
  });

  it('serializes concurrent invoices for the same party', async () => {
    const org = await tradeOrg(t, { creditLimitPolicy: 'block' });
    const c = await customer(t, org.ctx, { creditLimit: '100000' });
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => invoice(org, c.id, 40_000n, clerk(org.ctx))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(r.reason).toMatchObject({ code: 'ACCOUNTING_CREDIT_LIMIT_EXCEEDED' });
      }
    }
  });
});

describe('payments and allocation', () => {
  it('allocates under 20 concurrent callers without over-allocating', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, org.ctx);
    const inv = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 100_000n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.salesInvoice', id: inv.id }, org.ctx);
    const r = await api.createPayment(
      {
        direction: 'in',
        partyId: c.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 300_000n,
        postingDate: '2026-01-11',
        currency: USD,
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.receipt', id: r.id }, org.ctx);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        api.allocate(
          {
            from: { partyAccount: { partyId: c.id, account: { code: '1200' } } },
            to: { documentId: inv.id },
            amount: 10_000n,
            date: '2026-01-12',
          },
          org.ctx,
        ),
      ),
    );
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(10);
    for (const x of results) {
      if (x.status === 'rejected') {
        expect(x.reason).toMatchObject({ code: 'ACCOUNTING_OVER_ALLOCATION' });
      }
    }
    expect((await api.documentOutstanding({ documentId: inv.id }, org.ctx)).outstanding).toBe(0n);
    const listed = await api.listAllocations({ documentId: inv.id }, org.ctx);
    expect(listed.items).toHaveLength(10);
    await expect(
      t.db.delete(settlement).where(eq(settlement.toDocumentId, inv.id)),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
  });

  it('unallocates, reverses payments with their allocations and refuses to break bounds', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, org.ctx);
    const adv = await api.createPayment(
      {
        direction: 'in',
        partyId: c.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 1_000n,
        postingDate: '2026-01-05',
        currency: USD,
        purpose: 'advance',
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.receipt', id: adv.id }, org.ctx);
    const inv = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 600n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.salesInvoice', id: inv.id }, org.ctx);
    const a = await api.allocate(
      {
        from: { documentId: adv.id },
        to: { documentId: inv.id },
        amount: 400n,
        date: '2026-01-10',
      },
      org.ctx,
    );
    expect(await api.documentOutstanding({ documentId: adv.id }, org.ctx)).toMatchObject({
      outstanding: 600n,
      side: 'cr',
    });
    const undone = await api.unallocate({ allocationId: a.id }, org.ctx);
    expect(undone.reversed).toBe(true);
    expect(await api.unallocate({ allocationId: a.id }, org.ctx)).toMatchObject({
      reversed: true,
    });
    expect((await api.documentOutstanding({ documentId: inv.id }, org.ctx)).outstanding).toBe(600n);
    await api.allocate(
      {
        from: { documentId: adv.id },
        to: { documentId: inv.id },
        amount: 500n,
        date: '2026-01-11',
      },
      org.ctx,
    );
    await expect(
      api.allocate(
        {
          from: { documentId: adv.id },
          to: { documentId: inv.id },
          amount: 101n,
          date: '2026-01-11',
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_OVER_ALLOCATION' });
    await expect(
      api.allocate(
        {
          from: { documentId: inv.id },
          to: { documentId: inv.id },
          amount: 1n,
          date: '2026-01-11',
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_ALLOCATION_INVALID' });
    const allocId = uuidv7();
    const once = await api.allocate(
      {
        id: allocId,
        from: { documentId: adv.id },
        to: { documentId: inv.id },
        amount: 100n,
        date: '2026-01-12',
      },
      org.ctx,
    );
    const replay = await api.allocate(
      {
        id: allocId,
        from: { documentId: adv.id },
        to: { documentId: inv.id },
        amount: 100n,
        date: '2026-01-12',
        dimensions: { ignored: 'caller' },
      },
      org.ctx,
    );
    expect(replay.id).toBe(once.id);
    await expect(
      api.allocate(
        {
          id: allocId,
          from: { documentId: adv.id },
          to: { documentId: inv.id },
          amount: 50n,
          date: '2026-01-12',
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const reversed = await api.reverseDocument(
      { documentType: 'accounting.receipt', id: adv.id },
      org.ctx,
    );
    expect(reversed).toMatchObject({ status: 'reversed' });
    expect(
      (await api.listAllocations({ documentId: adv.id }, org.ctx)).items.map((x) => x.reversed),
    ).toEqual([true, true, true]);
    expect((await api.documentOutstanding({ documentId: inv.id }, org.ctx)).outstanding).toBe(600n);
    await expect(
      t.db.update(payment).set({ description: 'tamper' }).where(eq(payment.id, adv.id)),
    ).rejects.toMatchObject({ cause: { code: '55000' } });

    const r = await api.createPayment(
      {
        direction: 'in',
        partyId: c.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 600n,
        postingDate: '2026-01-12',
        currency: USD,
        allocations: [{ documentId: inv.id, amount: 550n, writeOff: 50n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.receipt', id: r.id }, org.ctx);
    const n = names(org, { C: c.id, I: inv.id });
    expect(await legs(t, org.ctx, `accounting:receipt:${r.id}:post`, n)).toEqual({
      'acct:Bank': 600n,
      'acct:AR:party:C:dr:I': -600n,
      'acct:BadDebts': 50n,
      'acct:AR:party:C': -50n,
    });
    await expect(
      api.reverseDocument({ documentType: 'accounting.salesInvoice', id: inv.id }, org.ctx),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_OVER_ALLOCATION' });
    await expect(
      api.createPayment(
        {
          direction: 'in',
          partyId: c.id,
          method: 'transfer',
          account: { code: '1100' },
          amount: 10n,
          postingDate: '2026-01-12',
          currency: USD,
          allocations: [{ documentId: inv.id, amount: 1n }],
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_OVER_ALLOCATION' });
    await expect(
      api.createPayment(
        {
          direction: 'out',
          partyId: c.id,
          method: 'transfer',
          account: { code: '4100' },
          amount: 10n,
          postingDate: '2026-01-12',
          currency: USD,
        },
        org.ctx,
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNTING_PARTY_ROLE_MISSING' });
    const events = await eventLogs(t, org.ctx.organizationId!, 'accounting.allocation.');
    expect(events.map((e) => e.type)).toEqual([
      'accounting.allocation.created',
      'accounting.allocation.reversed',
      'accounting.allocation.created',
      'accounting.allocation.created',
      'accounting.allocation.reversed',
      'accounting.allocation.reversed',
    ]);
  });

  it('reverses an invoice together with the allocations applied to it', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, org.ctx);
    const inv = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 600n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.salesInvoice', id: inv.id }, org.ctx);
    const cn = await api.createCreditNote(
      {
        side: 'sales',
        partyId: c.id,
        documentDate: '2026-01-11',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 100n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.salesCreditNote', id: cn.id }, org.ctx);
    await api.allocate(
      { from: { documentId: cn.id }, to: { documentId: inv.id }, amount: 100n, date: '2026-01-11' },
      org.ctx,
    );
    await api.reverseDocument(
      { documentType: 'accounting.salesInvoice', id: inv.id, date: '2026-01-12' },
      org.ctx,
    );
    expect(await api.documentOutstanding({ documentId: cn.id }, org.ctx)).toMatchObject({
      outstanding: 100n,
    });
    const tb = await api.trialBalance({ asOf: '2026-12-31' }, org.ctx);
    expect(
      tb.rows.filter((r) => !r.isGroup && r.balance !== 0n).map((r) => [r.code, r.balance]),
    ).toEqual([
      ['1200', -100n],
      ['4100', -100n],
    ]);
  });

  it('keeps organizations apart', async () => {
    const a = await tradeOrg(t);
    const b = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, a.ctx);
    const inv = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 600n }],
      },
      a.ctx,
    );
    await expect(
      api.getDocument({ documentType: 'accounting.salesInvoice', id: inv.id }, b.ctx),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(api.documentOutstanding({ documentId: inv.id }, b.ctx)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await api.listDocuments({}, b.ctx)).items).toEqual([]);
    expect(
      (await api.ageing({ side: 'receivable', asOf: '2026-12-31', buckets: [0] }, b.ctx)).items,
    ).toEqual([]);
  });

  it('reversing an on-account receipt reverses the later allocations that drew on it', async () => {
    const org = await tradeOrg(t);
    const api = t.core.api.accounting;
    const c = await customer(t, org.ctx);
    const r = await api.createPayment(
      {
        direction: 'in',
        partyId: c.id,
        method: 'transfer',
        account: { code: '1100' },
        amount: 400n,
        postingDate: '2026-01-05',
        currency: USD,
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.receipt', id: r.id }, org.ctx);
    const inv = await api.createSalesInvoice(
      {
        partyId: c.id,
        documentDate: '2026-01-10',
        currency: USD,
        lines: [{ account: { code: '4100' }, amount: 400n }],
      },
      org.ctx,
    );
    await api.submitDocument({ documentType: 'accounting.salesInvoice', id: inv.id }, org.ctx);
    const drawn = await api.allocate(
      {
        from: { partyAccount: { partyId: c.id, account: { mapping: 'ar.default' } } },
        to: { documentId: inv.id },
        amount: 400n,
        date: '2026-01-10',
      },
      org.ctx,
    );
    expect((await api.documentOutstanding({ documentId: inv.id }, org.ctx)).outstanding).toBe(0n);
    await api.reverseDocument({ documentType: 'accounting.receipt', id: r.id }, org.ctx);
    expect((await api.documentOutstanding({ documentId: inv.id }, org.ctx)).outstanding).toBe(400n);
    const [row] = (await api.listAllocations({ documentId: inv.id }, org.ctx)).items;
    expect(row).toMatchObject({ id: drawn.id, reversed: true });
  });
});
