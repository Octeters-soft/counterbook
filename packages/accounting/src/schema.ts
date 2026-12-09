// SPDX-License-Identifier: MIT
import { customFieldsColumn } from '@counterbook/core';
import { ledgerTransaction } from '@counterbook/ledger/schema';
import { party } from '@counterbook/party/schema';
import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const xid8 = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'xid8';
  },
});

export const cbAccounting = pgSchema('cb_accounting');

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const;
export const CASH_FLOW_CATEGORIES = ['operating', 'investing', 'financing', 'cash'] as const;
export const PERIOD_STATES = ['open', 'softClosed', 'hardClosed'] as const;
export const DOCUMENT_STATUSES = ['draft', 'submitted', 'posted', 'reversed', 'cancelled'] as const;
export const JOURNAL_KINDS = ['journal', 'contra', 'adjustment', 'pettyCash'] as const;
export const TRADE_KINDS = [
  'salesInvoice',
  'salesDebitNote',
  'salesCreditNote',
  'purchaseBill',
  'purchaseDebitNote',
  'purchaseCreditNote',
  'retentionRelease',
  'openingItem',
] as const;
export const PAYMENT_KINDS = ['receipt', 'payment'] as const;
export const PAYMENT_METHODS = ['cash', 'transfer', 'cheque', 'other'] as const;
export const PAYMENT_PURPOSES = ['settlement', 'advance'] as const;

export const settings = cbAccounting.table('settings', {
  organizationId: text('organization_id').primaryKey(),
  functionalCurrency: text('functional_currency').notNull(),
  currencyPrecision: integer('currency_precision').notNull(),
  timezone: text('timezone').notNull(),
  fiscalYearStartMonth: integer('fiscal_year_start_month').notNull(),
  fiscalYearStartDay: integer('fiscal_year_start_day').notNull(),
  creditLimitPolicy: text('credit_limit_policy', { enum: ['off', 'warn', 'block'] }).notNull(),
  taxProviderId: text('tax_provider_id'),
  withholdingProviderId: text('withholding_provider_id'),
  maxFutureDays: integer('max_future_days'),
  backdateLimitDays: integer('backdate_limit_days'),
  chartOfAccountsTemplateId: text('chart_of_accounts_template_id'),
  ...timestamps,
});

export const fiscalYear = cbAccounting.table(
  'fiscal_year',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    code: text('code').notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    status: text('status', { enum: ['open', 'closed'] })
      .notNull()
      .default('open'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('fiscal_year_code_idx').on(t.organizationId, t.code),
    uniqueIndex('fiscal_year_start_idx').on(t.organizationId, t.startDate),
  ],
);

export const fiscalPeriod = cbAccounting.table(
  'fiscal_period',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    fiscalYearId: uuid('fiscal_year_id')
      .notNull()
      .references(() => fiscalYear.id),
    number: integer('number').notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    status: text('status', { enum: PERIOD_STATES }).notNull().default('open'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('fiscal_period_number_idx').on(t.fiscalYearId, t.number),
    index('fiscal_period_dates_idx').on(t.organizationId, t.startDate, t.endDate),
  ],
);

export const fiscalPeriodStatusHistory = cbAccounting.table(
  'fiscal_period_status_history',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    periodId: uuid('period_id')
      .notNull()
      .references(() => fiscalPeriod.id),
    fromStatus: text('from_status', { enum: PERIOD_STATES }).notNull(),
    toStatus: text('to_status', { enum: PERIOD_STATES }).notNull(),
    reason: text('reason'),
    actor: jsonb('actor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('fiscal_period_status_history_period_idx').on(t.periodId)],
);

export const account = cbAccounting.table(
  'account',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    type: text('type', { enum: ACCOUNT_TYPES }).notNull(),
    subtype: text('subtype'),
    parentId: uuid('parent_id'),
    isGroup: boolean('is_group').notNull().default(false),
    status: text('status', { enum: ['active', 'inactive'] })
      .notNull()
      .default('active'),
    partyRole: text('party_role'),
    cashFlowCategory: text('cash_flow_category', { enum: CASH_FLOW_CATEGORIES }),
    currency: text('currency'),
    description: text('description'),
    chartTemplateKey: text('chart_template_key'),
    customFields: customFieldsColumn(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('account_code_idx').on(t.organizationId, t.code),
    index('account_parent_idx').on(t.organizationId, t.parentId),
    uniqueIndex('account_template_key_idx')
      .on(t.organizationId, t.chartTemplateKey)
      .where(sql`chart_template_key IS NOT NULL`),
  ],
);

export const defaultAccount = cbAccounting.table(
  'default_account',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    purpose: text('purpose').notNull(),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    ...timestamps,
  },
  (t) => [uniqueIndex('default_account_key_idx').on(t.organizationId, t.purpose, t.dimensions)],
);

export const partyDefaultAccount = cbAccounting.table(
  'party_default_account',
  {
    organizationId: text('organization_id').notNull(),
    partyId: uuid('party_id')
      .notNull()
      .references(() => party.id),
    role: text('role').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    ...timestamps,
  },
  (t) => [primaryKey({ name: 'party_default_account_pk', columns: [t.partyId, t.role] })],
);

export const accountDimensionRequirement = cbAccounting.table(
  'account_dimension_requirement',
  {
    organizationId: text('organization_id').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    dimensionKey: text('dimension_key').notNull(),
    requirement: text('requirement', { enum: ['required', 'forbidden'] }).notNull(),
    ...timestamps,
  },
  (t) => [
    primaryKey({
      name: 'account_dimension_requirement_pk',
      columns: [t.accountId, t.dimensionKey],
    }),
    index('account_dimension_requirement_org_idx').on(t.organizationId),
  ],
);

export const dimensionType = cbAccounting.table(
  'dimension_type',
  {
    organizationId: text('organization_id').notNull(),
    key: text('key').notNull(),
    label: text('label').notNull(),
    active: boolean('active').notNull().default(true),
    ...timestamps,
  },
  (t) => [primaryKey({ name: 'dimension_type_pk', columns: [t.organizationId, t.key] })],
);

export const dimensionValue = cbAccounting.table(
  'dimension_value',
  {
    organizationId: text('organization_id').notNull(),
    typeKey: text('type_key').notNull(),
    code: text('code').notNull(),
    label: text('label').notNull(),
    active: boolean('active').notNull().default(true),
    parentCode: text('parent_code'),
    ...timestamps,
  },
  (t) => [
    primaryKey({ name: 'dimension_value_pk', columns: [t.organizationId, t.typeKey, t.code] }),
  ],
);

export const journal = cbAccounting.table(
  'journal',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    kind: text('kind', { enum: JOURNAL_KINDS }).notNull(),
    number: text('number'),
    status: text('status', { enum: DOCUMENT_STATUSES }).notNull().default('draft'),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    currency: text('currency').notNull(),
    description: text('description'),
    externalReference: text('external_reference'),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    holdReason: text('hold_reason'),
    reversalDate: date('reversal_date', { mode: 'string' }),
    contentHash: text('content_hash').notNull(),
    createdBy: jsonb('created_by').notNull(),
    customFields: customFieldsColumn(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('journal_number_idx')
      .on(t.organizationId, t.kind, t.number)
      .where(sql`number IS NOT NULL`),
    index('journal_org_date_idx').on(t.organizationId, t.postingDate),
  ],
);

export const journalLine = cbAccounting.table(
  'journal_line',
  {
    journalId: uuid('journal_id')
      .notNull()
      .references(() => journal.id),
    lineNo: integer('line_no').notNull(),
    organizationId: text('organization_id').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    partyId: uuid('party_id').references(() => party.id),
    debit: bigint('debit', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    credit: bigint('credit', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    memo: text('memo'),
  },
  (t) => [
    primaryKey({ name: 'journal_line_pk', columns: [t.journalId, t.lineNo] }),
    index('journal_line_party_idx').on(t.partyId),
    index('journal_line_account_idx').on(t.accountId),
    check('journal_line_one_side', sql`(debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)`),
  ],
);

export const postedEntry = cbAccounting.table(
  'posted_entry',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    reference: text('reference').notNull(),
    kind: text('kind').notNull(),
    action: text('action', { enum: ['post', 'reverse'] }).notNull(),
    documentType: text('document_type'),
    documentId: uuid('document_id'),
    number: text('number'),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    description: text('description'),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    actor: jsonb('actor').notNull(),
    dbTransactionId: xid8('db_transaction_id')
      .notNull()
      .default(sql`pg_current_xact_id()`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('posted_entry_reference_idx').on(t.organizationId, t.reference),
    index('posted_entry_document_idx').on(t.organizationId, t.documentId),
  ],
);

export const postedEntryLedgerLink = cbAccounting.table(
  'posted_entry_ledger_link',
  {
    transactionId: uuid('transaction_id')
      .primaryKey()
      .references(() => ledgerTransaction.id),
    organizationId: text('organization_id').notNull(),
    postedEntryId: uuid('posted_entry_id')
      .notNull()
      .references(() => postedEntry.id),
  },
  (t) => [uniqueIndex('posted_entry_ledger_link_entry_idx').on(t.postedEntryId)],
);

const documentHeader = {
  number: text('number'),
  status: text('status', { enum: DOCUMENT_STATUSES }).notNull().default('draft'),
  postingDate: date('posting_date', { mode: 'string' }).notNull(),
  currency: text('currency').notNull(),
  description: text('description'),
  externalReference: text('external_reference'),
  dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
  holdReason: text('hold_reason'),
  reversalDate: date('reversal_date', { mode: 'string' }),
  contentHash: text('content_hash').notNull(),
  createdBy: jsonb('created_by').notNull(),
  customFields: customFieldsColumn(),
  submittedAt: timestamp('submitted_at', { withTimezone: true }),
  postedAt: timestamp('posted_at', { withTimezone: true }),
};

export interface RetentionTerms {
  readonly percent?: string;
  readonly amount?: string;
  readonly base: 'net' | 'gross';
}

export const invoice = cbAccounting.table(
  'invoice',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    kind: text('kind', { enum: TRADE_KINDS }).notNull(),
    partyId: uuid('party_id')
      .notNull()
      .references(() => party.id),
    partyRole: text('party_role').notNull(),
    controlAccountId: uuid('control_account_id')
      .notNull()
      .references(() => account.id),
    documentDate: date('document_date', { mode: 'string' }).notNull(),
    dueDate: date('due_date', { mode: 'string' }).notNull(),
    originalDocumentId: uuid('original_document_id').references((): AnyPgColumn => invoice.id),
    // The open-item side for kinds whose side is not fixed by the kind (opening items, retention
    // releases). Null means the side comes from TRADE_SPECS.
    balanceSide: text('balance_side', { enum: ['dr', 'cr'] }),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    pricesIncludeTax: boolean('prices_include_tax').notNull().default(false),
    taxProviderId: text('tax_provider_id'),
    taxProviderVersion: text('tax_provider_version'),
    taxRequestHash: text('tax_request_hash'),
    taxProviderResponse: jsonb('tax_provider_response'),
    withholdingProviderId: text('withholding_provider_id'),
    withholdingProviderVersion: text('withholding_provider_version'),
    withholdingProviderResponse: jsonb('withholding_provider_response'),
    retention: jsonb('retention').$type<RetentionTerms>(),
    retentionAccountId: uuid('retention_account_id').references(() => account.id),
    ...documentHeader,
    ...timestamps,
  },
  (t) => [
    uniqueIndex('invoice_number_idx')
      .on(t.organizationId, t.kind, t.number)
      .where(sql`number IS NOT NULL`),
    index('invoice_party_idx').on(t.organizationId, t.partyId),
    index('invoice_org_date_idx').on(t.organizationId, t.postingDate),
    index('invoice_source_idx').on(t.organizationId, t.sourceType, t.sourceId),
  ],
);

export const invoiceLine = cbAccounting.table(
  'invoice_line',
  {
    documentId: uuid('document_id')
      .notNull()
      .references(() => invoice.id),
    lineNo: integer('line_no').notNull(),
    organizationId: text('organization_id').notNull(),
    description: text('description'),
    quantity: numeric('quantity'),
    unitPrice: numeric('unit_price'),
    discount: bigint('discount', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    accountRef: jsonb('account_ref').$type<Record<string, string>>().notNull(),
    taxCategory: text('tax_category'),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    externalLineRef: jsonb('external_line_ref').$type<{ type: string; id: string }>(),
    customFields: customFieldsColumn(),
  },
  (t) => [
    primaryKey({ name: 'invoice_line_pk', columns: [t.documentId, t.lineNo] }),
    index('invoice_line_account_idx').on(t.accountId),
    check('invoice_line_amount', sql`amount >= 0`),
  ],
);

const taxColumns = {
  lineNo: integer('line_no').notNull(),
  organizationId: text('organization_id').notNull(),
  code: text('code').notNull(),
  rate: text('rate'),
  base: bigint('base', { mode: 'bigint' }),
  amount: bigint('amount', { mode: 'bigint' }).notNull(),
  accountId: uuid('account_id')
    .notNull()
    .references(() => account.id),
};

export const invoiceTaxLine = cbAccounting.table(
  'invoice_tax_line',
  {
    documentId: uuid('document_id')
      .notNull()
      .references(() => invoice.id),
    sourceLineNo: integer('source_line_no'),
    ...taxColumns,
    recoverable: boolean('recoverable').notNull().default(true),
    inclusive: boolean('inclusive').notNull().default(false),
    manual: boolean('manual').notNull().default(false),
  },
  (t) => [
    primaryKey({ name: 'invoice_tax_line_pk', columns: [t.documentId, t.lineNo] }),
    check('invoice_tax_line_amount', sql`amount >= 0`),
  ],
);

export const invoiceWithholdingLine = cbAccounting.table(
  'invoice_withholding_line',
  {
    documentId: uuid('document_id')
      .notNull()
      .references(() => invoice.id),
    sourceLineNo: integer('source_line_no'),
    ...taxColumns,
  },
  (t) => [
    primaryKey({ name: 'invoice_withholding_line_pk', columns: [t.documentId, t.lineNo] }),
    check('invoice_withholding_line_amount', sql`amount >= 0`),
  ],
);

export const payment = cbAccounting.table(
  'payment',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    kind: text('kind', { enum: PAYMENT_KINDS }).notNull(),
    partyId: uuid('party_id')
      .notNull()
      .references(() => party.id),
    partyRole: text('party_role').notNull(),
    method: text('method', { enum: PAYMENT_METHODS }).notNull(),
    purpose: text('purpose', { enum: PAYMENT_PURPOSES }).notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    cashOrBankAccountId: uuid('cash_or_bank_account_id')
      .notNull()
      .references(() => account.id),
    remainderAccountId: uuid('remainder_account_id')
      .notNull()
      .references(() => account.id),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    chequeNumber: text('cheque_number'),
    chequeDate: date('cheque_date', { mode: 'string' }),
    chequeId: uuid('cheque_id').references((): AnyPgColumn => cheque.id),
    withholdingProviderId: text('withholding_provider_id'),
    withholdingProviderVersion: text('withholding_provider_version'),
    withholdingProviderResponse: jsonb('withholding_provider_response'),
    ...documentHeader,
    ...timestamps,
  },
  (t) => [
    uniqueIndex('payment_number_idx')
      .on(t.organizationId, t.kind, t.number)
      .where(sql`number IS NOT NULL`),
    index('payment_party_idx').on(t.organizationId, t.partyId),
    index('payment_org_date_idx').on(t.organizationId, t.postingDate),
    check('payment_amount', sql`amount >= 0`),
  ],
);

export const paymentAllocation = cbAccounting.table(
  'payment_allocation',
  {
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payment.id),
    lineNo: integer('line_no').notNull(),
    organizationId: text('organization_id').notNull(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => invoice.id),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    writeOffAmount: bigint('write_off_amount', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
  },
  (t) => [
    primaryKey({ name: 'payment_allocation_pk', columns: [t.paymentId, t.lineNo] }),
    index('payment_allocation_document_idx').on(t.documentId),
    check('payment_allocation_amounts', sql`amount >= 0 AND write_off_amount >= 0`),
  ],
);

export const paymentWithholdingLine = cbAccounting.table(
  'payment_withholding_line',
  {
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payment.id),
    documentId: uuid('document_id').references(() => invoice.id),
    ...taxColumns,
  },
  (t) => [
    primaryKey({ name: 'payment_withholding_line_pk', columns: [t.paymentId, t.lineNo] }),
    check('payment_withholding_line_amount', sql`amount >= 0`),
  ],
);

export const advanceRecoveryLine = cbAccounting.table(
  'advance_recovery_line',
  {
    documentId: uuid('document_id')
      .notNull()
      .references(() => invoice.id),
    lineNo: integer('line_no').notNull(),
    organizationId: text('organization_id').notNull(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payment.id),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'advance_recovery_line_pk', columns: [t.documentId, t.lineNo] }),
    check('advance_recovery_line_amount', sql`amount > 0`),
  ],
);

export const settlement = cbAccounting.table(
  'settlement',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    partyId: uuid('party_id')
      .notNull()
      .references(() => party.id),
    fromAccount: text('from_account').notNull(),
    toAccount: text('to_account').notNull(),
    fromDocumentType: text('from_document_type'),
    fromDocumentId: uuid('from_document_id'),
    toDocumentType: text('to_document_type').notNull(),
    toDocumentId: uuid('to_document_id').notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    allocationDate: date('allocation_date', { mode: 'string' }).notNull(),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    reference: text('reference').notNull(),
    transactionId: uuid('transaction_id')
      .notNull()
      .references(() => ledgerTransaction.id),
    actor: jsonb('actor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('settlement_reference_idx').on(t.organizationId, t.reference),
    index('settlement_to_idx').on(t.organizationId, t.toDocumentId),
    index('settlement_from_idx').on(t.organizationId, t.fromDocumentId),
    index('settlement_party_idx').on(t.organizationId, t.partyId),
    check('settlement_amount', sql`amount > 0`),
  ],
);

export const BANK_ACCOUNT_STATUSES = ['active', 'inactive'] as const;
export const CHEQUE_DIRECTIONS = ['received', 'issued'] as const;
export const CHEQUE_STATUSES = [
  'pending',
  'issued',
  'received',
  'presented',
  'deposited',
  'cleared',
  'bounced',
  'returned',
  'cancelled',
] as const;
export const STATEMENT_LINE_STATUSES = ['unmatched', 'matched', 'ignored'] as const;
export const RECONCILIATION_STATUSES = ['draft', 'finalized'] as const;

export const bankAccount = cbAccounting.table(
  'bank_account',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    bankPartyId: uuid('bank_party_id')
      .notNull()
      .references(() => party.id),
    accountName: text('account_name').notNull(),
    accountNumber: text('account_number'),
    branch: text('branch'),
    routingNumber: text('routing_number'),
    chequeClearing: boolean('cheque_clearing').notNull().default(true),
    status: text('status', { enum: BANK_ACCOUNT_STATUSES }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('bank_account_coa_idx').on(t.organizationId, t.accountId),
    index('bank_account_party_idx').on(t.organizationId, t.bankPartyId),
  ],
);

export const cheque = cbAccounting.table(
  'cheque',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    direction: text('direction', { enum: CHEQUE_DIRECTIONS }).notNull(),
    bankAccountId: uuid('bank_account_id').references(() => bankAccount.id),
    drawnOnBankPartyId: uuid('drawn_on_bank_party_id').references(() => party.id),
    number: text('number').notNull(),
    partyId: uuid('party_id')
      .notNull()
      .references(() => party.id),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    issueDate: date('issue_date', { mode: 'string' }).notNull(),
    chequeDate: date('cheque_date', { mode: 'string' }).notNull(),
    status: text('status', { enum: CHEQUE_STATUSES }).notNull(),
    paymentId: uuid('payment_id').references(() => payment.id),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('cheque_payment_idx')
      .on(t.paymentId)
      .where(sql`payment_id IS NOT NULL`),
    index('cheque_status_idx').on(t.organizationId, t.status, t.chequeDate),
    check('cheque_amount', sql`amount > 0`),
  ],
);

export const chequeHistory = cbAccounting.table('cheque_history', {
  id: uuid('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  chequeId: uuid('cheque_id')
    .notNull()
    .references(() => cheque.id),
  status: text('status', { enum: CHEQUE_STATUSES }).notNull(),
  eventDate: date('event_date', { mode: 'string' }).notNull(),
  reference: text('reference'),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const bankStatement = cbAccounting.table(
  'bank_statement',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    bankAccountId: uuid('bank_account_id')
      .notNull()
      .references(() => bankAccount.id),
    statementRef: text('statement_ref').notNull(),
    openingBalance: bigint('opening_balance', { mode: 'bigint' }),
    closingBalance: bigint('closing_balance', { mode: 'bigint' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('bank_statement_ref_idx').on(t.organizationId, t.bankAccountId, t.statementRef),
  ],
);

export const bankStatementLine = cbAccounting.table(
  'bank_statement_line',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    statementId: uuid('statement_id')
      .notNull()
      .references(() => bankStatement.id),
    bankAccountId: uuid('bank_account_id')
      .notNull()
      .references(() => bankAccount.id),
    lineNo: integer('line_no').notNull(),
    lineDate: date('line_date', { mode: 'string' }).notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    description: text('description').notNull(),
    reference: text('reference'),
    counterparty: text('counterparty'),
    externalId: text('external_id'),
    contentHash: text('content_hash').notNull(),
    status: text('status', { enum: STATEMENT_LINE_STATUSES }).notNull().default('unmatched'),
  },
  (t) => [
    uniqueIndex('bank_statement_line_no_idx').on(t.statementId, t.lineNo),
    uniqueIndex('bank_statement_line_external_idx')
      .on(t.bankAccountId, t.externalId)
      .where(sql`external_id IS NOT NULL`),
    uniqueIndex('bank_statement_line_hash_idx').on(t.bankAccountId, t.contentHash),
  ],
);

export const bankReconciliationMatch = cbAccounting.table(
  'bank_reconciliation_match',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    statementLineId: uuid('statement_line_id')
      .notNull()
      .references(() => bankStatementLine.id),
    postingSequenceNo: bigint('posting_sequence_no', { mode: 'bigint' }).notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    reconciliationId: uuid('reconciliation_id').references(
      (): AnyPgColumn => bankReconciliation.id,
    ),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('bank_reconciliation_match_pair_idx').on(t.statementLineId, t.postingSequenceNo),
    index('bank_reconciliation_match_seq_idx').on(t.organizationId, t.postingSequenceNo),
  ],
);

export const bankReconciliation = cbAccounting.table('bank_reconciliation', {
  id: uuid('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  bankAccountId: uuid('bank_account_id')
    .notNull()
    .references(() => bankAccount.id),
  asOf: date('as_of', { mode: 'string' }).notNull(),
  statementBalance: bigint('statement_balance', { mode: 'bigint' }).notNull(),
  bookBalance: bigint('book_balance', { mode: 'bigint' }).notNull(),
  status: text('status', { enum: RECONCILIATION_STATUSES }).notNull().default('draft'),
  ...timestamps,
});

export const PETTY_CASH_STATUSES = ['active', 'closed'] as const;
export const GUARANTEE_DIRECTIONS = ['given', 'received'] as const;
export const GUARANTEE_STATUSES = [
  'draft',
  'active',
  'expired',
  'released',
  'invoked',
  'cancelled',
] as const;
export const GUARANTEE_HISTORY_KINDS = [
  'issue',
  'amend',
  'renew',
  'release',
  'invoke',
  'cancel',
] as const;
export const ADVANCE_PAYMENT_SCHEDULE_MODES = ['percent', 'fixed', 'schedule'] as const;

export const pettyCashFund = cbAccounting.table(
  'petty_cash_fund',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => account.id),
    custodianPartyId: uuid('custodian_party_id')
      .notNull()
      .references(() => party.id),
    bankAccountId: uuid('bank_account_id')
      .notNull()
      .references(() => account.id),
    imprestAmount: bigint('imprest_amount', { mode: 'bigint' }).notNull(),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    status: text('status', { enum: PETTY_CASH_STATUSES }).notNull().default('active'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('petty_cash_fund_account_idx').on(t.organizationId, t.accountId),
    index('petty_cash_fund_custodian_idx').on(t.organizationId, t.custodianPartyId),
    check('petty_cash_imprest', sql`imprest_amount > 0`),
  ],
);

export const guarantee = cbAccounting.table(
  'guarantee',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    direction: text('direction', { enum: GUARANTEE_DIRECTIONS }).notNull(),
    type: text('type').notNull(),
    issuingBankPartyId: uuid('issuing_bank_party_id')
      .notNull()
      .references(() => party.id),
    counterpartyPartyId: uuid('counterparty_party_id')
      .notNull()
      .references(() => party.id),
    referenceNo: text('reference_no').notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    marginAmount: bigint('margin_amount', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    marginAccountId: uuid('margin_account_id').references(() => account.id),
    bankAccountId: uuid('bank_account_id').references(() => account.id),
    issueDate: date('issue_date', { mode: 'string' }).notNull(),
    expiryDate: date('expiry_date', { mode: 'string' }).notNull(),
    claimExpiryDate: date('claim_expiry_date', { mode: 'string' }),
    alertDaysBefore: jsonb('alert_days_before').$type<number[]>().notNull().default([]),
    dimensions: jsonb('dimensions').$type<Record<string, string>>().notNull().default({}),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    status: text('status', { enum: GUARANTEE_STATUSES }).notNull(),
    ...timestamps,
  },
  (t) => [
    index('guarantee_status_idx').on(t.organizationId, t.status, t.expiryDate),
    index('guarantee_party_idx').on(t.organizationId, t.counterpartyPartyId),
    check('guarantee_amount', sql`amount > 0`),
    check('guarantee_margin', sql`margin_amount >= 0`),
  ],
);

export const guaranteeHistory = cbAccounting.table('guarantee_history', {
  id: uuid('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  guaranteeId: uuid('guarantee_id')
    .notNull()
    .references(() => guarantee.id),
  kind: text('kind', { enum: GUARANTEE_HISTORY_KINDS }).notNull(),
  eventDate: date('event_date', { mode: 'string' }).notNull(),
  amount: bigint('amount', { mode: 'bigint' }),
  expiryDate: date('expiry_date', { mode: 'string' }),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const guaranteeAlert = cbAccounting.table(
  'guarantee_alert',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    guaranteeId: uuid('guarantee_id')
      .notNull()
      .references(() => guarantee.id),
    threshold: integer('threshold').notNull(),
    asOf: date('as_of', { mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('guarantee_alert_idx').on(t.guaranteeId, t.threshold)],
);

export const retentionReleaseSchedule = cbAccounting.table(
  'retention_release_schedule',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => invoice.id),
    lineNo: integer('line_no').notNull(),
    dueDate: date('due_date', { mode: 'string' }),
    milestone: text('milestone'),
    percent: numeric('percent'),
    amount: bigint('amount', { mode: 'bigint' }),
    releasedDocumentId: uuid('released_document_id').references((): AnyPgColumn => invoice.id),
  },
  (t) => [uniqueIndex('retention_release_schedule_idx').on(t.documentId, t.lineNo)],
);

export const advancePaymentSchedule = cbAccounting.table(
  'advance_payment_schedule',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payment.id),
    mode: text('mode', { enum: ADVANCE_PAYMENT_SCHEDULE_MODES }).notNull(),
    percent: numeric('percent'),
    fixedAmount: bigint('fixed_amount', { mode: 'bigint' }),
    ...timestamps,
  },
  (t) => [uniqueIndex('advance_payment_schedule_payment_idx').on(t.organizationId, t.paymentId)],
);

export const advancePaymentScheduleLine = cbAccounting.table(
  'advance_payment_schedule_line',
  {
    scheduleId: uuid('schedule_id')
      .notNull()
      .references(() => advancePaymentSchedule.id),
    lineNo: integer('line_no').notNull(),
    organizationId: text('organization_id').notNull(),
    dueDate: date('due_date', { mode: 'string' }).notNull(),
    amount: bigint('amount', { mode: 'bigint' }).notNull(),
  },
  (t) => [
    uniqueIndex('advance_payment_schedule_line_idx').on(t.scheduleId, t.lineNo),
    check('advance_payment_schedule_line_amount', sql`amount > 0`),
  ],
);

export const yearEndClose = cbAccounting.table(
  'year_end_close',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    fiscalYearId: uuid('fiscal_year_id')
      .notNull()
      .references(() => fiscalYear.id),
    runNumber: integer('run_number').notNull(),
    reference: text('reference').notNull(),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    postedEntryId: uuid('posted_entry_id').references(() => postedEntry.id),
    netProfit: bigint('net_profit', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('year_end_close_run_idx').on(t.fiscalYearId, t.runNumber),
    uniqueIndex('year_end_close_reference_idx').on(t.organizationId, t.reference),
  ],
);

export const OPENING_KINDS = ['gl', 'party'] as const;

export const openingBalanceImport = cbAccounting.table(
  'opening_balance_import',
  {
    id: uuid('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    importReference: text('import_reference').notNull(),
    kind: text('kind', { enum: OPENING_KINDS }).notNull(),
    goLiveDate: date('go_live_date', { mode: 'string' }).notNull(),
    contentHash: text('content_hash').notNull(),
    reference: text('reference').notNull(),
    postedEntryId: uuid('posted_entry_id').references(() => postedEntry.id),
    result: jsonb('result').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('opening_balance_import_ref_idx').on(t.organizationId, t.kind, t.importReference),
  ],
);
