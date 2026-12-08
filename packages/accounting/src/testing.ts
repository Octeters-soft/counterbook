// SPDX-License-Identifier: MIT

/**
 * Accounting's cases for the tenant isolation suite (`@counterbook/test-utils/isolation`):
 * inputs for services whose rules span several fields, which the generator
 * cannot satisfy. Every id comes from organization A.
 */
interface WorldA {
  id(table: string): string;
}

const account = (a: WorldA) => ({ id: a.id('oc_accounting.account') });

const invoice = (a: WorldA) => ({
  partyId: a.id('oc_party.party'),
  documentDate: '2026-02-10',
  currency: 'USD',
  lines: [{ account: account(a), amount: '100' }],
});

const balanced = (a: WorldA) => ({
  postingDate: '2026-02-10',
  currency: 'USD',
  lines: [
    { account: account(a), debit: '100' },
    { account: account(a), credit: '100' },
  ],
});

export const accountingIsolationCases = {
  'accounting.createJournal': { input: balanced },
  'accounting.postAdjustment': { input: balanced },
  'accounting.createSalesInvoice': { input: invoice },
  'accounting.createPurchaseBill': { input: invoice },
  'accounting.createCreditNote': {
    input: (a: WorldA) => ({
      ...invoice(a),
      side: 'sales',
      originalDocumentId: a.id('oc_accounting.invoice'),
    }),
  },
  'accounting.createDebitNote': {
    input: (a: WorldA) => ({
      ...invoice(a),
      side: 'purchase',
      originalDocumentId: a.id('oc_accounting.invoice'),
    }),
  },
  'accounting.setAdvancePaymentSchedule': {
    input: (a: WorldA) => ({ paymentId: a.id('oc_accounting.payment'), percentOfDocument: '10' }),
  },
  'accounting.setRetentionSchedule': {
    input: (a: WorldA) => ({
      documentId: a.id('oc_accounting.invoice'),
      lines: [{ dueDate: '2026-06-30', percent: '5' }],
    }),
  },
} as const;
