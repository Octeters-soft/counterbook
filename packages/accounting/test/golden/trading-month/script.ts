// SPDX-License-Identifier: MIT
import type { CallContext } from '@counterbook/core';
import { customer, supplier, tradeOrg } from '../../helpers.js';
import type { T } from '../../helpers.js';

export interface Scenario {
  readonly ctx: CallContext;
  readonly acct: Record<string, string>;
  readonly parties: { c1: string; c2: string; s1: string };
  readonly docs: Record<string, string>;
}

export async function script(t: T): Promise<Scenario> {
  const org = await tradeOrg(t, { taxProviderId: 'test-tax', withholdingProviderId: 'test-wh' });
  const { ctx } = org;
  const api = t.core.api.accounting;
  const c1 = (await customer(t, ctx, { paymentTermsDays: 30 }, 'Northwind')).id;
  const c2 = (await customer(t, ctx, { paymentTermsDays: 14 }, 'Contoso')).id;
  const s1 = (await supplier(t, ctx, { paymentTermsDays: 30 }, 'Fabrikam')).id;
  const docs: Record<string, string> = {};
  const post = async (name: string, documentType: string, id: string) => {
    docs[name] = id;
    await api.submitDocument({ documentType: documentType as 'accounting.receipt', id }, ctx);
  };
  const receipt = (
    partyId: string,
    date: string,
    amount: bigint,
    extra: { purpose?: 'advance'; allocations?: { documentId: string; amount: bigint }[] } = {},
  ) =>
    api.createPayment(
      {
        direction: 'in',
        partyId,
        method: 'transfer',
        account: { code: '1100' },
        amount,
        postingDate: date,
        currency: 'USD',
        ...extra,
      },
      ctx,
    );

  const ra = await receipt(c1, '2026-01-03', 100_000n, { purpose: 'advance' });
  await post('RA', 'accounting.receipt', ra.id);
  const invA = await api.createSalesInvoice(
    {
      partyId: c1,
      documentDate: '2026-01-05',
      currency: 'USD',
      description: 'Fit-out, stage 1',
      lines: [
        {
          account: { code: '4100' },
          description: 'Fit-out works',
          quantity: '4',
          unitPrice: '50000',
          taxCategory: 'standard',
        },
      ],
      retention: { percent: '5' },
      advanceRecoveries: [{ paymentId: ra.id, amount: 50_000n }],
    },
    ctx,
  );
  await post('INV-A', 'accounting.salesInvoice', invA.id);
  const invB = await api.createSalesInvoice(
    {
      partyId: c2,
      documentDate: '2026-01-08',
      currency: 'USD',
      lines: [{ account: { code: '4100' }, amount: 80_000n, taxCategory: 'standard' }],
    },
    ctx,
  );
  await post('INV-B', 'accounting.salesInvoice', invB.id);
  const bl1 = await api.createPurchaseBill(
    {
      partyId: s1,
      documentDate: '2026-01-10',
      currency: 'USD',
      externalReference: 'F-1001',
      lines: [{ account: { code: '5100' }, amount: 50_000n, taxCategory: 'standard' }],
    },
    ctx,
  );
  await post('BL1', 'accounting.purchaseBill', bl1.id);
  const rc1 = await receipt(c1, '2026-01-15', 100_000n, {
    allocations: [{ documentId: invA.id, amount: 100_000n }],
  });
  await post('RC1', 'accounting.receipt', rc1.id);
  const cn = await api.createCreditNote(
    {
      side: 'sales',
      partyId: c2,
      documentDate: '2026-01-18',
      currency: 'USD',
      originalDocumentId: invB.id,
      lines: [{ account: { code: '4100' }, amount: 10_000n, taxCategory: 'standard' }],
    },
    ctx,
  );
  await post('CN', 'accounting.salesCreditNote', cn.id);
  await api.allocate(
    {
      from: { documentId: cn.id },
      to: { documentId: invB.id },
      amount: 11_500n,
      date: '2026-01-18',
    },
    ctx,
  );
  const rc2 = await receipt(c2, '2026-01-20', 50_000n);
  await post('RC2', 'accounting.receipt', rc2.id);
  await api.allocate(
    {
      from: { partyAccount: { partyId: c2, account: { mapping: 'ar.default' } } },
      to: { documentId: invB.id },
      amount: 30_000n,
      date: '2026-01-25',
    },
    ctx,
  );
  const py1 = await api.createPayment(
    {
      direction: 'out',
      partyId: s1,
      method: 'cheque',
      chequeNumber: '000123',
      account: { code: '1100' },
      amount: 55_000n,
      postingDate: '2026-01-28',
      currency: 'USD',
      allocations: [{ documentId: bl1.id, amount: 57_500n }],
    },
    ctx,
  );
  await post('PY1', 'accounting.payment', py1.id);
  const bl2 = await api.createPurchaseBill(
    {
      partyId: s1,
      documentDate: '2026-01-30',
      currency: 'USD',
      lines: [{ account: { code: '5200' }, amount: 20_000n }],
    },
    ctx,
  );
  await post('BL2', 'accounting.purchaseBill', bl2.id);
  return { ctx, acct: org.acct, parties: { c1, c2, s1 }, docs };
}

export async function reports(t: T, s: Scenario): Promise<Record<string, unknown>> {
  const api = t.core.api.accounting;
  const buckets = [0, 30, 60];
  return {
    'trial-balance': await api.trialBalance({ asOf: '2026-01-31' }, s.ctx),
    'ageing-receivable': await api.ageing(
      { side: 'receivable', asOf: '2026-01-31', buckets },
      s.ctx,
    ),
    'ageing-receivable-by-document-date': await api.ageing(
      { side: 'receivable', asOf: '2026-01-31', buckets, basis: 'document' },
      s.ctx,
    ),
    'ageing-payable': await api.ageing({ side: 'payable', asOf: '2026-01-31', buckets }, s.ctx),
    'statement-c1': await api.partyStatement(
      { partyId: s.parties.c1, from: '2026-01-01', to: '2026-01-31' },
      s.ctx,
    ),
    'statement-c2-without-allocations': await api.partyStatement(
      { partyId: s.parties.c2, from: '2026-01-01', to: '2026-01-31', showAllocations: false },
      s.ctx,
    ),
    'statement-s1': await api.partyStatement(
      { partyId: s.parties.s1, role: 'supplier', from: '2026-01-01', to: '2026-01-31' },
      s.ctx,
    ),
  };
}
