// SPDX-License-Identifier: MIT
import { contribute, defineNumberingSeries, definePlugin, pluginRef } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { accountRulesPoint, clockPoint, postingGuardsPoint } from '@counterbook/ledger';
import { referenceChecksPoint } from '@counterbook/party';
import { and, eq } from 'drizzle-orm';
import { accountServices } from './accounts.js';
import { bankServices } from './bank.js';
import { fundServices } from './funds.js';
import { guaranteeServices } from './guarantees.js';
import { retentionServices } from './retention.js';
import { calendarServices, loadSettings } from './calendar.js';
import { todayIn } from './dates.js';
import { dimensionServices } from './dimensions.js';
import { allocationServices } from './allocations.js';
import { DEFAULT_NUMBER_FORMATS, documentServices } from './documents.js';
import type { JournalKind } from './documents.js';
import { accountingGuards } from './guards.js';
import {
  accountingEvents,
  accountSubtypesPoint,
  coaTemplatesPoint,
  dimensionsPoint,
  mappingKeysPoint,
  postingRulesPoint,
  guaranteeTypesPoint,
  submissionChecksPoint,
  statementParsersPoint,
  taxProvidersPoint,
  withholdingProvidersPoint,
} from './model.js';
import { DEFAULT_PAYMENT_FORMATS, paymentServices } from './payments.js';
import type { PaymentKind } from './payments.js';
import { postingRulesListener, postingServices } from './posting.js';
import { openingServices } from './opening.js';
import { receivableServices } from './receivables.js';
import { yearServices } from './year.js';
import { reportServices } from './reports.js';
import * as schema from './schema.js';
import { account, journalLine, partyDefaultAccount, payment, invoice } from './schema.js';
import { taxServices } from './tax.js';
import { DEFAULT_TRADE_FORMATS, tradeServices } from './trade.js';
import type { TradeKind } from './trade.js';
import { accountingEndpoints } from './endpoints.js';

export * from './model.js';
export { accountingApprovables } from './approvables.js';
export { AccountOutput } from './accounts.js';
export { AllocationOutput } from './allocations.js';
export { AnyDocumentOutput, DocumentOutput, DOCUMENT_TYPES } from './documents.js';
export type { JournalKind } from './documents.js';
export { PaymentOutput, PAYMENT_DOCUMENT_TYPES } from './payments.js';
export type { PaymentKind } from './payments.js';
export { InvoiceOutput, INVOICE_TYPES } from './trade.js';
export type { TradeKind } from './trade.js';
export { assertPostingRules, postingRuleConflicts } from './posting.js';

export const services = {
  ...calendarServices,
  ...accountServices,
  ...dimensionServices,
  ...documentServices,
  ...tradeServices,
  ...paymentServices,
  ...allocationServices,
  ...taxServices,
  ...postingServices,
  ...reportServices,
  ...receivableServices,
  ...bankServices,
  ...fundServices,
  ...guaranteeServices,
  ...retentionServices,
  ...yearServices,
  ...openingServices,
};

export type AccountingServices = typeof services;

export const accountingRef = pluginRef<'accounting', AccountingServices>('accounting');

export const accountingMigrations = new URL('../migrations/', import.meta.url);

export type DocumentKind = JournalKind | TradeKind | PaymentKind;

const KIND_LABELS: Record<DocumentKind, string> = {
  journal: 'journal vouchers',
  contra: 'contra vouchers',
  adjustment: 'adjustment vouchers',
  pettyCash: 'petty cash vouchers',
  salesInvoice: 'sales invoices',
  salesDebitNote: 'sales debit notes',
  salesCreditNote: 'sales credit notes',
  purchaseBill: 'purchase bills',
  purchaseDebitNote: 'purchase debit notes',
  purchaseCreditNote: 'purchase credit notes',
  retentionRelease: 'retention releases',
  openingItem: 'opening items',
  receipt: 'receipts',
  payment: 'payments',
};

export interface AccountingOptions {
  readonly glWriters?: 'accounting' | 'any';
  readonly numberFormats?: Partial<Record<DocumentKind, string>>;
}

async function partyReferenced(
  ctx: ServiceContext,
  partyId: string,
  role?: string,
): Promise<boolean> {
  const lines = await ctx.tx
    .select({ id: journalLine.journalId })
    .from(journalLine)
    .innerJoin(account, eq(account.id, journalLine.accountId))
    .where(
      and(
        eq(journalLine.organizationId, ctx.organizationId),
        eq(journalLine.partyId, partyId),
        role ? eq(account.partyRole, role) : undefined,
      ),
    )
    .limit(1);
  if (lines.length) return true;
  const trades = await ctx.tx
    .select({ id: invoice.id })
    .from(invoice)
    .where(
      and(
        eq(invoice.organizationId, ctx.organizationId),
        eq(invoice.partyId, partyId),
        role ? eq(invoice.partyRole, role) : undefined,
      ),
    )
    .limit(1);
  if (trades.length) return true;
  const payments = await ctx.tx
    .select({ id: payment.id })
    .from(payment)
    .where(
      and(
        eq(payment.organizationId, ctx.organizationId),
        eq(payment.partyId, partyId),
        role ? eq(payment.partyRole, role) : undefined,
      ),
    )
    .limit(1);
  if (payments.length) return true;
  const defaults = await ctx.tx
    .select({ id: partyDefaultAccount.accountId })
    .from(partyDefaultAccount)
    .where(
      and(
        eq(partyDefaultAccount.organizationId, ctx.organizationId),
        eq(partyDefaultAccount.partyId, partyId),
        role ? eq(partyDefaultAccount.role, role) : undefined,
      ),
    )
    .limit(1);
  return defaults.length > 0;
}

export function accounting(options: AccountingOptions = {}) {
  const formats: Record<DocumentKind, string> = {
    ...DEFAULT_NUMBER_FORMATS,
    ...DEFAULT_TRADE_FORMATS,
    ...DEFAULT_PAYMENT_FORMATS,
    ...options.numberFormats,
  };
  return definePlugin({
    id: 'accounting',
    version: '0.0.0',
    dependsOn: { ledger: '>=0.0.0', party: '>=0.0.0' },
    schema,
    migrations: { folder: accountingMigrations },
    services,
    events: accountingEvents,
    listeners: [postingRulesListener],
    extensibleEntities: ['account', 'journal', 'invoice', 'invoice_line', 'payment'],
    numberingSeries: (Object.keys(formats) as DocumentKind[]).map((kind) =>
      defineNumberingSeries({
        id: `accounting.${kind}`,
        defaultFormat: formats[kind],
        description: `Numbers of ${KIND_LABELS[kind]}`,
      }),
    ),
    extensions: {
      dimensions: dimensionsPoint,
      accountSubtypes: accountSubtypesPoint,
      coaTemplates: coaTemplatesPoint,
      mappingKeys: mappingKeysPoint,
      postingRules: postingRulesPoint,
      submissionChecks: submissionChecksPoint,
      taxProviders: taxProvidersPoint,
      withholdingProviders: withholdingProvidersPoint,
      statementParsers: statementParsersPoint,
      guaranteeTypes: guaranteeTypesPoint,
    },
    contributes: [
      ...accountingGuards({ glWriters: options.glWriters ?? 'accounting' }).map((g) =>
        contribute(postingGuardsPoint, g),
      ),
      contribute(accountRulesPoint, {
        book: 'gl',
        pattern: 'acct:*:party:*:dr:*',
        bounds: { min: 0n },
      }),
      contribute(accountRulesPoint, {
        book: 'gl',
        pattern: 'acct:*:party:*:cr:*',
        bounds: { max: 0n },
      }),
      // Dates the ledger fills in itself follow the organization's time zone.
      contribute(clockPoint, {
        id: 'accounting',
        today: async (ctx) => todayIn((await loadSettings(ctx))?.timezone ?? 'UTC'),
      }),
      contribute(referenceChecksPoint, {
        id: 'accounting.documents',
        isReferenced: partyReferenced,
      }),
    ],
    endpoints: accountingEndpoints,
    permissions: [
      { id: 'accounting.setup', description: 'Set up accounting for the organization' },
      { id: 'accounting.read', description: 'Read accounts, settings, periods and documents' },
      { id: 'accounting.account.manage', description: 'Manage the chart of accounts and mappings' },
      { id: 'accounting.dimension.manage', description: 'Manage dimensions and dimension rules' },
      { id: 'accounting.journal.write', description: 'Create, edit and cancel journal vouchers' },
      {
        id: 'accounting.salesInvoice.write',
        description: 'Create, edit and cancel sales invoices and sales notes',
      },
      {
        id: 'accounting.purchaseBill.write',
        description: 'Create, edit and cancel purchase bills and purchase notes',
      },
      {
        id: 'accounting.payment.write',
        description: 'Create, edit and cancel payments and receipts',
      },
      { id: 'accounting.allocation.write', description: 'Allocate and unallocate open items' },
      {
        id: 'accounting.creditLimit.override',
        description: 'Post sales documents beyond the credit limit',
      },
      { id: 'accounting.document.submit', description: 'Submit documents for posting' },
      { id: 'accounting.document.resume', description: 'Approve or reject held documents' },
      { id: 'accounting.document.reverse', description: 'Reverse posted documents' },
      { id: 'accounting.period.manage', description: 'Create fiscal years, close periods' },
      { id: 'accounting.period.adjust', description: 'Post adjustments into soft-closed periods' },
      { id: 'accounting.period.reopenHard', description: 'Reopen hard-closed periods' },
      { id: 'accounting.backdate', description: 'Post beyond the backdating limit' },
      { id: 'accounting.report.read', description: 'Read financial reports' },
      { id: 'accounting.bank.manage', description: 'Register bank accounts' },
      { id: 'accounting.cheque.manage', description: 'Move cheques through their lifecycle' },
      { id: 'accounting.bank.reconcile', description: 'Import statements and reconcile the bank' },
      { id: 'accounting.pettyCash.write', description: 'Operate petty cash funds' },
      { id: 'accounting.guarantee.manage', description: 'Issue and maintain guarantees' },
      {
        id: 'accounting.fiscalYear.close',
        description: 'Close a fiscal year into retained earnings',
      },
      { id: 'accounting.opening.import', description: 'Import opening balances' },
    ],
  });
}
