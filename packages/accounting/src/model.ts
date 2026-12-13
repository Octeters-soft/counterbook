// SPDX-License-Identifier: MIT
import { defineError, defineEvent, extensionPoint } from '@counterbook/core';
import type { EventDefinition, ExtensionPointRef, ServiceContext } from '@counterbook/core';
import { bigintAmount } from '@counterbook/core/money';
import { z } from 'zod';
import type { ACCOUNT_TYPES, CASH_FLOW_CATEGORIES, PERIOD_STATES } from './schema.js';

export type AccountType = (typeof ACCOUNT_TYPES)[number];
export type CashFlowCategory = (typeof CASH_FLOW_CATEGORIES)[number];
export type PeriodState = (typeof PERIOD_STATES)[number];

export const AccountingNotSetUp = defineError('ACCOUNTING_NOT_SET_UP', {
  status: 409,
  message:
    'Accounting has not been set up for this organization yet. Run the accounting setup first.',
});
export const AccountingSettingsLocked = defineError<{ field: string }>(
  'ACCOUNTING_SETTINGS_LOCKED',
  {
    status: 409,
    message:
      'The accounting setting {field} cannot be changed because entries have already been posted.',
  },
);
export const AccountingFiscalYearInvalid = defineError<{ reason: string }>(
  'ACCOUNTING_FISCAL_YEAR_INVALID',
  { status: 422, message: 'The fiscal year definition is invalid ({reason}).' },
);
export const AccountingPeriodNotFound = defineError<{ date: string }>(
  'ACCOUNTING_PERIOD_NOT_FOUND',
  {
    status: 422,
    message:
      'No fiscal period covers the date {date}. Create the fiscal year that contains it first.',
  },
);
export const AccountingPeriodOrder = defineError<{ periodId: string; blockingPeriodId: string }>(
  'ACCOUNTING_PERIOD_ORDER',
  {
    status: 409,
    message:
      'Period {periodId} cannot be closed while the earlier period {blockingPeriodId} is still open. Close the earlier period first.',
  },
);
export const PeriodClosed = defineError<{ date: string; periodId: string; state: string }>(
  'PERIOD_CLOSED',
  {
    status: 422,
    message:
      'The date {date} falls in period {periodId}, which is {state}. Use a date in an open period.',
  },
);
export const AccountingFutureDate = defineError<{ date: string; latest: string }>(
  'ACCOUNTING_FUTURE_DATE',
  {
    status: 422,
    message: 'The date {date} is too far in the future; the latest allowed date is {latest}.',
  },
);
export const AccountingBackdateLimit = defineError<{ date: string; earliest: string }>(
  'ACCOUNTING_BACKDATE_LIMIT',
  {
    status: 422,
    message: 'The date {date} is too far in the past; the earliest allowed date is {earliest}.',
  },
);
export const CurrencyNotSupported = defineError<{ currency: string; functional: string }>(
  'CURRENCY_NOT_SUPPORTED',
  {
    status: 422,
    message:
      'The currency {currency} is not supported; only the functional currency {functional} can be used.',
  },
);
export const AccountingAccountNotFound = defineError<{ account: string }>(
  'ACCOUNTING_ACCOUNT_NOT_FOUND',
  { status: 404, message: 'The account {account} was not found.' },
);
export const AccountingAccountInactive = defineError<{ accountId: string }>(
  'ACCOUNTING_ACCOUNT_INACTIVE',
  { status: 422, message: 'The account {accountId} is inactive and cannot be posted to.' },
);
export const AccountingAccountIsGroup = defineError<{ accountId: string }>(
  'ACCOUNTING_ACCOUNT_IS_GROUP',
  {
    status: 422,
    message:
      'The account {accountId} is a group account and cannot be posted to. Use one of its child accounts.',
  },
);
export const AccountingAccountInUse = defineError<{ accountId: string; field: string }>(
  'ACCOUNTING_ACCOUNT_IN_USE',
  {
    status: 409,
    message:
      'The {field} of account {accountId} cannot be changed because the account already has postings.',
  },
);
export const AccountingAccountParentInvalid = defineError<{ accountId: string; reason: string }>(
  'ACCOUNTING_ACCOUNT_PARENT_INVALID',
  {
    status: 422,
    message:
      'The parent of account {accountId} is invalid ({reason}). The parent must be an existing group account.',
  },
);
export const AccountingSubtypeNotAllowed = defineError<{
  subtype: string;
  type?: string;
  reason: string;
}>('ACCOUNTING_SUBTYPE_NOT_ALLOWED', {
  status: 422,
  message: (p) =>
    p.subtype
      ? `The account subtype ${p.subtype} is not allowed here (${p.reason}).`
      : `This account needs a subtype that is not set (${p.reason}).`,
});
export const AccountingCoaAlreadyApplied = defineError<{ applied: string; requested: string }>(
  'ACCOUNTING_COA_ALREADY_APPLIED',
  {
    status: 409,
    message:
      'The chart of accounts template {applied} is already applied, so {requested} cannot be applied.',
  },
);
export const AccountingCoaTemplateInvalid = defineError<{ templateId: string; reason: string }>(
  'ACCOUNTING_COA_TEMPLATE_INVALID',
  { status: 422, message: 'The chart of accounts template {templateId} is invalid: {reason}.' },
);
export const AccountingMappingMissing = defineError<{ key: string }>('ACCOUNTING_MAPPING_MISSING', {
  status: 422,
  message: 'No account is mapped to {key}. Map an account to it first.',
});
export const AccountingMappingAmbiguous = defineError<{ key: string; accountIds: string[] }>(
  'ACCOUNTING_MAPPING_AMBIGUOUS',
  {
    status: 422,
    message:
      'More than one account is mapped to {key} ({accountIds}). Give dimensions that select only one.',
  },
);
export const AccountingMappingKeyUnknown = defineError<{ key: string }>(
  'ACCOUNTING_MAPPING_KEY_UNKNOWN',
  { status: 422, message: 'The account mapping key {key} is not known.' },
);
export const AccountingPartyRequired = defineError<{ accountId: string }>(
  'ACCOUNTING_PARTY_REQUIRED',
  { status: 422, message: 'The account {accountId} needs a party on every line that posts to it.' },
);
export const AccountingPartyNotAllowed = defineError<{ accountId: string }>(
  'ACCOUNTING_PARTY_NOT_ALLOWED',
  {
    status: 422,
    message:
      'The account {accountId} does not track parties, so a line posting to it cannot name one.',
  },
);
export const AccountingPartyRoleMissing = defineError<{ partyId: string; role: string }>(
  'ACCOUNTING_PARTY_ROLE_MISSING',
  { status: 422, message: 'The party {partyId} does not have the role {role}.' },
);
export const AccountingPartyBlocked = defineError<{ partyId: string }>('ACCOUNTING_PARTY_BLOCKED', {
  status: 422,
  message: 'The party {partyId} is blocked and cannot be used in new postings.',
});
export const AccountingDimensionUnknown = defineError<{ key: string }>(
  'ACCOUNTING_DIMENSION_UNKNOWN',
  { status: 422, message: 'The dimension {key} is not known.' },
);
export const AccountingDimensionValueInvalid = defineError<{ key: string; values: string[] }>(
  'ACCOUNTING_DIMENSION_VALUE_INVALID',
  { status: 422, message: 'These values are not valid for the dimension {key}: {values}.' },
);
export const AccountingDimensionRequired = defineError<{ key: string; accountId: string }>(
  'ACCOUNTING_DIMENSION_REQUIRED',
  {
    status: 422,
    message: (p) =>
      p.accountId
        ? `The dimension ${p.key} is required for account ${p.accountId}.`
        : `The dimension ${p.key} is required.`,
  },
);
export const AccountingDimensionForbidden = defineError<{ key: string; accountId: string }>(
  'ACCOUNTING_DIMENSION_FORBIDDEN',
  {
    status: 422,
    message: (p) =>
      p.accountId
        ? `The dimension ${p.key} is not allowed for account ${p.accountId}.`
        : `The dimension ${p.key} is not allowed here.`,
  },
);
export const AccountingDimensionKeyTaken = defineError<{ key: string }>(
  'ACCOUNTING_DIMENSION_KEY_TAKEN',
  { status: 409, message: 'A dimension with the key {key} already exists.' },
);
export const AccountingUnbalanced = defineError<{ debit: string; credit: string }>(
  'ACCOUNTING_UNBALANCED',
  {
    status: 422,
    message:
      'The entry does not balance: debits are {debit} and credits are {credit}. Debits must equal credits and no line may be zero.',
  },
);
export const AccountingInvalidState = defineError<{
  documentId: string;
  status: string;
  action: string;
}>('ACCOUNTING_INVALID_STATE', {
  status: 409,
  message: 'Cannot {action} {documentId} because it is {status}.',
});
export const AccountingAlreadyPosted = defineError<{ reference: string }>(
  'ACCOUNTING_ALREADY_POSTED',
  { status: 409, message: 'An entry with the reference {reference} has already been posted.' },
);
export const AccountingPostingRuleMissing = defineError<{ source: string }>(
  'ACCOUNTING_POSTING_RULE_MISSING',
  { status: 422, message: 'No posting rule is registered for the source {source}.' },
);
export const AccountingPostingRuleConflict = defineError<{ source: string; rules: string[] }>(
  'ACCOUNTING_POSTING_RULE_CONFLICT',
  {
    status: 500,
    message: 'More than one posting rule is registered for the source {source} ({rules}).',
  },
);
export const AccountingGlWriteOutsideAccounting = defineError<{ reference: string }>(
  'ACCOUNTING_GL_WRITE_OUTSIDE_ACCOUNTING',
  {
    status: 422,
    message:
      'The general ledger posting {reference} was not made through accounting. Post it through the accounting services instead.',
  },
);
export const AccountingOverAllocation = defineError<{
  account: string;
  outstanding?: string;
  requested?: string;
}>('ACCOUNTING_OVER_ALLOCATION', {
  status: 422,
  message: (p) =>
    p.requested !== undefined && p.outstanding !== undefined
      ? `Cannot allocate ${p.requested} against ${p.account}; only ${p.outstanding} is outstanding.`
      : `The amount allocated against ${p.account} is more than is outstanding.`,
});
export const AccountingCreditLimitExceeded = defineError<{
  partyId: string;
  limit: string;
  exposure: string;
}>('ACCOUNTING_CREDIT_LIMIT_EXCEEDED', {
  status: 422,
  message:
    'This would take the exposure of party {partyId} to {exposure}, over its credit limit of {limit}.',
});
export const AccountingTaxProviderMissing = defineError<{
  kind: 'tax' | 'withholding';
  providerId?: string;
}>('ACCOUNTING_TAX_PROVIDER_MISSING', {
  status: 422,
  message: (p) =>
    p.providerId
      ? `The ${p.kind} provider ${p.providerId} is not installed.`
      : `No ${p.kind} provider is configured. Set one in the accounting settings.`,
});
export const AccountingTaxResultInvalid = defineError<{ providerId: string; reason: string }>(
  'ACCOUNTING_TAX_RESULT_INVALID',
  { status: 422, message: 'The tax provider {providerId} returned an invalid result: {reason}.' },
);
export const AccountingAllocationInvalid = defineError<{ reason: string }>(
  'ACCOUNTING_ALLOCATION_INVALID',
  { status: 422, message: 'The allocation is invalid ({reason}).' },
);
export const AccountingChequeInvalidTransition = defineError<{
  chequeId: string;
  from: string;
  to: string;
}>('ACCOUNTING_CHEQUE_INVALID_TRANSITION', {
  status: 422,
  message: 'Cheque {chequeId} cannot move from {from} to {to}.',
});
export const AccountingReconciliationMismatch = defineError<{
  statementBalance: string;
  computed: string;
}>('ACCOUNTING_RECONCILIATION_MISMATCH', {
  status: 422,
  message:
    'The reconciliation does not match: the statement shows {statementBalance} but the computed amount is {computed}.',
});
export const AccountingPettyCashInvalid = defineError<{ fundId: string; reason: string }>(
  'ACCOUNTING_PETTY_CASH_INVALID',
  {
    status: 422,
    message: (p) =>
      p.fundId
        ? `The petty cash fund ${p.fundId} cannot be used this way (${p.reason}).`
        : `The petty cash fund is invalid (${p.reason}).`,
  },
);
export const AccountingGuaranteeInvalid = defineError<{ guaranteeId: string; reason: string }>(
  'ACCOUNTING_GUARANTEE_INVALID',
  {
    status: 422,
    message: (p) =>
      p.guaranteeId
        ? `The guarantee ${p.guaranteeId} is not valid for this action (${p.reason}).`
        : `The guarantee is invalid (${p.reason}).`,
  },
);
export const AccountingRetentionInvalid = defineError<{ documentId: string; reason: string }>(
  'ACCOUNTING_RETENTION_INVALID',
  { status: 422, message: 'The retention on {documentId} is invalid ({reason}).' },
);
export const AccountingYearNotReady = defineError<{ fiscalYearId: string; reason: string }>(
  'ACCOUNTING_YEAR_NOT_READY',
  { status: 422, message: 'The fiscal year {fiscalYearId} is not ready to close ({reason}).' },
);
export const AccountingOpeningPartyDefaultAccount = defineError<{ accountId: string }>(
  'ACCOUNTING_OPENING_PARTY_DEFAULT_ACCOUNT',
  {
    status: 422,
    message:
      'The account {accountId} tracks parties, so it cannot take a general opening balance. Enter its opening balances per party instead.',
  },
);

export interface DimensionProvider {
  readonly key: string;
  readonly label: string;
  validate(ctx: ServiceContext, values: readonly string[]): Promise<readonly string[]>;
  list?(
    ctx: ServiceContext,
    query: { search?: string | undefined; limit: number },
  ): Promise<{ value: string; label: string }[]>;
}

export interface AccountSubtype {
  readonly id: string;
  readonly types: readonly AccountType[];
  readonly partyLedger?: { readonly defaultRole?: string };
  readonly contra?: boolean;
  readonly cashFlowCategory: CashFlowCategory;
  readonly unique?: boolean;
  readonly description?: string;
}

export interface CoaTemplateAccount {
  readonly key: string;
  readonly code: string;
  readonly name: string;
  readonly type: AccountType;
  readonly subtype?: string;
  readonly parentKey?: string;
  readonly isGroup?: boolean;
  readonly partyRole?: string;
  readonly cashFlowCategory?: CashFlowCategory;
  readonly description?: string;
}

export interface ChartOfAccountsTemplate {
  readonly id: string;
  readonly label: string;
  readonly accounts: readonly CoaTemplateAccount[];
  readonly mappings?: Readonly<Record<string, string>>;
}

export interface MappingKey {
  readonly key: string;
  readonly subtypes?: readonly string[];
  readonly required?: boolean;
  readonly description?: string;
}

export type AccountRef =
  { readonly id: string } | { readonly code: string } | { readonly mapping: string };

export interface JournalDraftLine {
  readonly account: AccountRef;
  readonly amount: bigint;
  readonly party?:
    | {
        readonly id: string;
        readonly openItem?: { readonly side: 'dr' | 'cr'; readonly documentId: string } | undefined;
      }
    | undefined;
  readonly dimensions?: Readonly<Record<string, string>> | undefined;
  readonly memo?: string | undefined;
}

export interface JournalDraft {
  readonly postingDate: string;
  readonly description?: string | undefined;
  readonly dimensions?: Readonly<Record<string, string>> | undefined;
  readonly source: { readonly type: string; readonly id: string };
  readonly lines: readonly JournalDraftLine[];
}

export interface ResolvedAccount {
  readonly id: string;
  readonly code: string;
  readonly type: AccountType;
  readonly subtype: string | null;
  readonly partyRole: string | null;
}

export interface RuleHelpers {
  allocate(amount: bigint, ratios: readonly (number | bigint | string)[]): bigint[];
  readonly functionalAsset: string;
  resolveAccount(
    ref: AccountRef,
    dimensions?: Readonly<Record<string, string>>,
  ): Promise<ResolvedAccount>;
  getOpenItem(item: {
    accountId: string;
    partyId: string;
    side: 'dr' | 'cr';
    documentId: string;
    asOf?: string;
  }): Promise<bigint>;
}

export interface PostingRule<P = unknown> {
  readonly id: string;
  readonly source: string | EventDefinition;
  readonly replaces?: string;
  when?(payload: P): boolean;
  reference?(payload: P, meta: { eventId?: string; sourceId?: string }): string;
  build(ctx: ServiceContext, payload: P, helpers: RuleHelpers): Promise<JournalDraft>;
}

export type PostingRuleProvider = PostingRule<never>;

export interface SubmissionSubject {
  readonly documentType: string;
  readonly documentId: string;
  readonly number: string | null;
  readonly amount: bigint;
  readonly currency: string;
  /**
   * `amount` in the organization's functional currency, when the family knows it. Approval rules
   * compare thresholds with it.
   */
  readonly functionalAmount?: bigint;
  readonly partyId?: string;
  readonly dimensions: Readonly<Record<string, string>>;
  readonly postingDate: string;
  readonly createdBy: unknown;
}

export type SubmissionDecision = { decision: 'proceed' } | { decision: 'hold'; reason?: string };

export interface SubmissionCheck {
  readonly id: string;
  readonly documentTypes?: readonly string[];
  check(ctx: ServiceContext, subject: SubmissionSubject): Promise<SubmissionDecision>;
}

/** A service whose input names one document, for hooks on that service. */
export interface ServiceDocumentRef {
  /** `<plugin>.<service>`, for example `procurement.resumeRequisition`. */
  readonly service: string;
  /**
   * The document the call is about, or null when the input names none. Without `documentType`
   * the id is looked up among all of the family's document types.
   */
  documentOf(
    input: unknown,
  ): { readonly documentType?: string; readonly documentId: string } | null;
}

export interface ResumeInput {
  readonly documentType: string;
  readonly documentId: string;
  readonly outcome: 'approved' | 'rejected';
  readonly reason?: string;
}

/**
 * How a family of documents is held and released, so an approvals engine can take over the
 * release. Each family exports one; the host passes the ones it wants to
 * `platform({ approvals: { documents } })`.
 */
export interface ApprovableDocuments {
  /** The owning plugin. */
  readonly plugin: string;
  readonly documentTypes: readonly string[];
  /** The point where this family runs its submission checks. */
  readonly checks: ExtensionPointRef<SubmissionCheck>;
  /** Manual release services: refused while an approval request is open. */
  readonly resumeServices: readonly ServiceDocumentRef[];
  /** Services that cancel a held document: they cancel its open approval request. */
  readonly cancelServices: readonly ServiceDocumentRef[];
  /** Releases a held document as its resume service does, without that service's permission. */
  resume(ctx: ServiceContext, input: ResumeInput): Promise<void>;
}

export interface TaxParty {
  readonly id: string;
  readonly kind: 'person' | 'organization';
  readonly roles: readonly string[];
  readonly taxIdentifiers: readonly { readonly type: string; readonly value: unknown }[];
}

export interface TaxRequestLine {
  readonly lineId: string;
  readonly amount: bigint;
  readonly quantity?: string;
  readonly taxCategory?: string;
  readonly ref?: { readonly type: string; readonly id: string };
  readonly dimensions: Readonly<Record<string, string>>;
}

export interface TaxRequest {
  readonly side: 'sales' | 'purchase';
  readonly kind: string;
  readonly documentDate: string;
  readonly postingDate: string;
  readonly currency: string;
  readonly precision: number;
  readonly party: TaxParty;
  readonly pricesIncludeTax: boolean;
  readonly lines: readonly TaxRequestLine[];
}

export interface TaxLineResult {
  readonly code: string;
  readonly rate: string;
  readonly base: bigint;
  readonly amount: bigint;
  readonly account: AccountRef;
  readonly recoverable: boolean;
  readonly inclusive: boolean;
}

export interface TaxResult {
  readonly providerVersion: string;
  readonly lines: readonly { readonly lineId: string; readonly taxes: readonly TaxLineResult[] }[];
}

export interface TaxProvider {
  readonly id: string;
  readonly description?: string;
  calculate(ctx: ServiceContext, req: TaxRequest): Promise<TaxResult>;
}

export interface WithholdingAllocation {
  readonly documentId: string;
  readonly kind: string;
  readonly documentDate: string;
  readonly net: bigint;
  readonly tax: bigint;
  readonly gross: bigint;
  readonly amount: bigint;
}

export interface WithholdingRequest {
  readonly stage: 'document' | 'payment';
  readonly side: 'sales' | 'purchase';
  readonly kind: string;
  readonly postingDate: string;
  readonly currency: string;
  readonly precision: number;
  readonly party: TaxParty;
  readonly documentDate?: string;
  readonly lines?: readonly (TaxRequestLine & { readonly tax: bigint })[];
  readonly amount?: bigint;
  readonly allocations?: readonly WithholdingAllocation[];
}

export interface WithholdingLineResult {
  readonly code: string;
  readonly rate: string;
  readonly base: bigint;
  readonly amount: bigint;
  readonly account: AccountRef;
  readonly lineId?: string | undefined;
  readonly documentId?: string | undefined;
}

export interface WithholdingResult {
  readonly providerVersion: string;
  readonly lines: readonly WithholdingLineResult[];
}

export interface WithholdingProvider {
  readonly id: string;
  readonly description?: string;
  calculate(ctx: ServiceContext, req: WithholdingRequest): Promise<WithholdingResult>;
}

export const dimensionsPoint = extensionPoint<DimensionProvider>('accounting.dimensions', {
  cardinality: 'many',
});
export const accountSubtypesPoint = extensionPoint<AccountSubtype>('accounting.accountSubtypes', {
  cardinality: 'many',
});
export const coaTemplatesPoint = extensionPoint<ChartOfAccountsTemplate>(
  'accounting.coaTemplates',
  { cardinality: 'many' },
);
export const mappingKeysPoint = extensionPoint<MappingKey>('accounting.mappingKeys', {
  cardinality: 'many',
});
export const postingRulesPoint = extensionPoint<PostingRule<never>>('accounting.postingRules', {
  cardinality: 'many',
});
export const submissionChecksPoint = extensionPoint<SubmissionCheck>(
  'accounting.submissionChecks',
  { cardinality: 'many' },
);

export const taxProvidersPoint = extensionPoint<TaxProvider>('accounting.taxProviders', {
  cardinality: 'many',
});
export const withholdingProvidersPoint = extensionPoint<WithholdingProvider>(
  'accounting.withholdingProviders',
  { cardinality: 'many' },
);

export interface StatementLineDraft {
  readonly date: string;
  readonly amount: bigint;
  readonly description: string;
  readonly reference?: string | undefined;
  readonly counterparty?: string | undefined;
  readonly externalId?: string | undefined;
}

export interface StatementParser {
  readonly id: string;
  readonly label: string;
  parse(
    bytes: Uint8Array,
    options?: Readonly<Record<string, unknown>>,
  ): StatementLineDraft[] | Promise<StatementLineDraft[]>;
}

export const statementParsersPoint = extensionPoint<StatementParser>(
  'accounting.statementParsers',
  {
    cardinality: 'many',
  },
);

export interface GuaranteeType {
  readonly id: string;
  readonly label: string;
  readonly directions?: readonly ('given' | 'received')[] | undefined;
}

export const guaranteeTypesPoint = extensionPoint<GuaranteeType>('accounting.guaranteeTypes', {
  cardinality: 'many',
});

export const BUILT_IN_GUARANTEE_TYPES = ['bid', 'performance', 'advance', 'retention'] as const;

export function definePostingRule<P>(rule: PostingRule<P>): PostingRule<never> {
  return rule;
}

const op = (cashFlowCategory: CashFlowCategory) => ({ cashFlowCategory });

export const builtInSubtypes: readonly AccountSubtype[] = [
  { id: 'bank', types: ['asset'], ...op('cash') },
  { id: 'cash', types: ['asset'], ...op('cash') },
  { id: 'chequeClearing', types: ['asset', 'liability'], ...op('operating') },
  {
    id: 'receivable',
    types: ['asset'],
    partyLedger: { defaultRole: 'customer' },
    ...op('operating'),
  },
  {
    id: 'payable',
    types: ['liability'],
    partyLedger: { defaultRole: 'supplier' },
    ...op('operating'),
  },
  { id: 'advance', types: ['asset', 'liability'], partyLedger: {}, ...op('operating') },
  { id: 'retention', types: ['asset', 'liability'], partyLedger: {}, ...op('operating') },
  { id: 'tax', types: ['asset', 'liability'], ...op('operating') },
  { id: 'withholding', types: ['asset', 'liability'], ...op('operating') },
  { id: 'stock', types: ['asset'], ...op('operating') },
  { id: 'fixedAsset', types: ['asset'], ...op('investing') },
  { id: 'accumulatedDepreciation', types: ['asset'], contra: true, ...op('investing') },
  { id: 'goodsReceivedNotInvoiced', types: ['liability'], ...op('operating') },
  { id: 'priceVariance', types: ['expense'], ...op('operating') },
  { id: 'rounding', types: ['income', 'expense'], ...op('operating') },
  { id: 'guaranteeMargin', types: ['asset'], ...op('operating') },
  { id: 'openingBalanceEquity', types: ['equity'], unique: true, ...op('financing') },
  { id: 'retainedEarnings', types: ['equity'], unique: true, ...op('financing') },
  { id: 'otherCurrentAsset', types: ['asset'], ...op('operating') },
  { id: 'otherAsset', types: ['asset'], ...op('investing') },
  { id: 'currentLiability', types: ['liability'], ...op('operating') },
  { id: 'longTermLiability', types: ['liability'], ...op('financing') },
  { id: 'equity', types: ['equity'], ...op('financing') },
  { id: 'income', types: ['income'], ...op('operating') },
  { id: 'otherIncome', types: ['income'], ...op('operating') },
  { id: 'costOfSales', types: ['expense'], ...op('operating') },
  { id: 'expense', types: ['expense'], ...op('operating') },
  { id: 'otherExpense', types: ['expense'], ...op('operating') },
];

export const builtInMappingKeys: readonly MappingKey[] = [
  { key: 'ar.default', subtypes: ['receivable'] },
  { key: 'ap.default', subtypes: ['payable'] },
  { key: 'tax.output.default', subtypes: ['tax'] },
  { key: 'tax.input.default', subtypes: ['tax'] },
  { key: 'rounding', subtypes: ['rounding'] },
  { key: 'retainedEarnings', subtypes: ['retainedEarnings'], required: true },
  { key: 'openingBalanceEquity', subtypes: ['openingBalanceEquity'] },
  { key: 'cheque.inHand', subtypes: ['chequeClearing'] },
  { key: 'cheque.issued', subtypes: ['chequeClearing'] },
  { key: 'writeOff.receivable', subtypes: ['expense', 'otherExpense'] },
  { key: 'writeOff.payable', subtypes: ['income', 'otherIncome'] },
  { key: 'retention.receivable', subtypes: ['retention'] },
  { key: 'retention.payable', subtypes: ['retention'] },
  { key: 'advance.received', subtypes: ['advance'] },
  { key: 'advance.paid', subtypes: ['advance'] },
  { key: 'guarantee.margin', subtypes: ['cash', 'otherCurrentAsset', 'otherAsset'] },
  {
    key: 'guarantee.invocation',
    subtypes: ['expense', 'otherExpense', 'income', 'otherIncome', 'receivable', 'payable'],
  },
  { key: 'withholding.payable', subtypes: ['withholding'] },
  { key: 'withholding.receivable', subtypes: ['withholding'] },
];

export function isDebitNormal(type: AccountType): boolean {
  return type === 'asset' || type === 'expense';
}

export const ACCOUNT_PREFIX = 'acct:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ParsedAddress {
  readonly accountId: string;
  readonly partyId?: string;
  readonly side?: 'dr' | 'cr';
  readonly documentId?: string;
}

export function accountAddress(
  accountId: string,
  party?: { id: string; openItem?: { side: 'dr' | 'cr'; documentId: string } | undefined },
): string {
  const base = `${ACCOUNT_PREFIX}${accountId}`;
  if (!party) return base;
  const withParty = `${base}:party:${party.id}`;
  return party.openItem
    ? `${withParty}:${party.openItem.side}:${party.openItem.documentId}`
    : withParty;
}

export function parseAddress(address: string): ParsedAddress | undefined {
  const s = address.split(':');
  if (s[0] !== 'acct' || !s[1] || !UUID.test(s[1])) return undefined;
  const accountId = s[1].toLowerCase();
  if (s.length === 2) return { accountId };
  if (s[2] !== 'party' || !s[3] || !UUID.test(s[3])) return undefined;
  const partyId = s[3].toLowerCase();
  if (s.length === 4) return { accountId, partyId };
  if (s.length !== 6 || (s[4] !== 'dr' && s[4] !== 'cr') || !s[5] || !UUID.test(s[5])) {
    return undefined;
  }
  return { accountId, partyId, side: s[4], documentId: s[5].toLowerCase() };
}

export const DIMENSION_KEY = /^[a-z][a-zA-Z0-9_]{0,63}$/;
export const DimensionKey = z.string().regex(DIMENSION_KEY);
export const Dimensions = z.record(DimensionKey, z.string().min(1).max(255));
export const IsoDate = z.iso.date();
export const Amount = bigintAmount();

export const AccountRefInput = z.union([
  z.object({ id: z.uuid() }).strict(),
  z.object({ code: z.string().min(1).max(32) }).strict(),
  z.object({ mapping: z.string().min(1).max(128) }).strict(),
]);

export const JournalDraftInput = z.object({
  postingDate: IsoDate,
  description: z.string().max(2000).optional(),
  dimensions: Dimensions.optional(),
  source: z.object({ type: z.string().min(1).max(128), id: z.string().min(1).max(128) }),
  lines: z
    .array(
      z.object({
        account: AccountRefInput,
        amount: Amount,
        party: z
          .object({
            id: z.uuid(),
            openItem: z.object({ side: z.enum(['dr', 'cr']), documentId: z.uuid() }).optional(),
          })
          .optional(),
        dimensions: Dimensions.optional(),
        memo: z.string().max(500).optional(),
      }),
    )
    .min(2)
    .max(1000),
});

export const PostingResult = z.object({
  postedEntryId: z.string(),
  reference: z.string(),
  transactionId: z.string(),
  postingDate: z.string(),
  entries: z.array(
    z.object({
      account: z.string(),
      accountId: z.string(),
      partyId: z.string().nullable(),
      amount: z.bigint(),
      dimensions: z.record(z.string(), z.string()),
    }),
  ),
});
export type PostingResult = z.output<typeof PostingResult>;

const amountString = z.string().regex(/^-?\d+$/);

export const accountCreated = defineEvent({
  type: 'accounting.account.created',
  version: 1,
  schema: z.object({ accountId: z.string(), code: z.string(), type: z.string() }),
});
export const accountUpdated = defineEvent({
  type: 'accounting.account.updated',
  version: 1,
  schema: z.object({ accountId: z.string(), fields: z.array(z.string()) }),
});

const documentPayload = z.object({
  documentType: z.string(),
  documentId: z.string(),
  number: z.string().nullable(),
  partyId: z.string().optional(),
  amount: amountString,
});

export const documentSubmitted = defineEvent({
  type: 'accounting.document.submitted',
  version: 1,
  schema: documentPayload,
});
export const documentHeld = defineEvent({
  type: 'accounting.document.held',
  version: 1,
  schema: documentPayload.extend({ checkId: z.string(), reason: z.string().optional() }),
});
export const documentPosted = defineEvent({
  type: 'accounting.document.posted',
  version: 1,
  schema: documentPayload.extend({ postedEntryId: z.string(), transactionId: z.string() }),
});
export const documentCancelled = defineEvent({
  type: 'accounting.document.cancelled',
  version: 1,
  schema: documentPayload,
});
export const documentReversed = defineEvent({
  type: 'accounting.document.reversed',
  version: 1,
  schema: documentPayload.extend({ postedEntryId: z.string(), transactionId: z.string() }),
});
export const fiscalPeriodStatusHistoryd = defineEvent({
  type: 'accounting.period.stateChanged',
  version: 1,
  schema: z.object({
    periodId: z.string(),
    fiscalYearId: z.string(),
    from: z.enum(['open', 'softClosed', 'hardClosed']),
    to: z.enum(['open', 'softClosed', 'hardClosed']),
  }),
});

export const allocationCreated = defineEvent({
  type: 'accounting.allocation.created',
  version: 1,
  schema: z.object({
    allocationId: z.string(),
    partyId: z.string(),
    fromDocumentId: z.string().nullable(),
    toDocumentId: z.string(),
    amount: amountString,
    transactionId: z.string(),
  }),
});
export const allocationReversed = defineEvent({
  type: 'accounting.allocation.reversed',
  version: 1,
  schema: z.object({
    allocationId: z.string(),
    partyId: z.string(),
    amount: amountString,
    transactionId: z.string(),
  }),
});
export const chequeTransitioned = defineEvent({
  type: 'accounting.cheque.transitioned',
  version: 1,
  schema: z.object({
    chequeId: z.string(),
    paymentId: z.string().nullable(),
    from: z.string(),
    to: z.string(),
    date: z.string(),
  }),
});
export const statementImported = defineEvent({
  type: 'accounting.statement.imported',
  version: 1,
  schema: z.object({
    statementId: z.string(),
    bankAccountId: z.string(),
    lineCount: z.string(),
  }),
});
export const guaranteeExpiring = defineEvent({
  type: 'accounting.guarantee.expiring',
  version: 1,
  schema: z.object({
    guaranteeId: z.string(),
    expiryDate: z.string(),
    threshold: z.string(),
  }),
});
export const guaranteeExpired = defineEvent({
  type: 'accounting.guarantee.expired',
  version: 1,
  schema: z.object({ guaranteeId: z.string(), expiryDate: z.string() }),
});
export const guaranteeRenewed = defineEvent({
  type: 'accounting.guarantee.renewed',
  version: 1,
  schema: z.object({
    guaranteeId: z.string(),
    expiryDate: z.string(),
    amount: amountString,
  }),
});
export const reconciliationFinalized = defineEvent({
  type: 'accounting.reconciliation.finalized',
  version: 1,
  schema: z.object({
    reconciliationId: z.string(),
    bankAccountId: z.string(),
    asOf: z.string(),
    statementBalance: amountString,
  }),
});
export const fiscalYearEndClosed = defineEvent({
  type: 'accounting.fiscalYear.closed',
  version: 1,
  schema: z.object({
    fiscalYearId: z.string(),
    run: z.string(),
    netProfit: amountString,
  }),
});
export const openingBalancesImported = defineEvent({
  type: 'accounting.openingBalances.imported',
  version: 1,
  schema: z.object({
    batchRef: z.string(),
    kind: z.enum(['gl', 'party']),
    goLiveDate: z.string(),
  }),
});
export const creditLimitExceeded = defineEvent({
  type: 'accounting.creditLimit.exceeded',
  version: 1,
  schema: z.object({
    partyId: z.string(),
    documentType: z.string(),
    documentId: z.string(),
    limit: amountString,
    exposure: amountString,
    overridden: z.boolean(),
  }),
});

export const accountingEvents = {
  accountCreated,
  accountUpdated,
  documentSubmitted,
  documentHeld,
  documentPosted,
  documentCancelled,
  documentReversed,
  fiscalPeriodStatusHistoryd,
  allocationCreated,
  allocationReversed,
  chequeTransitioned,
  statementImported,
  reconciliationFinalized,
  guaranteeExpiring,
  guaranteeExpired,
  guaranteeRenewed,
  fiscalYearEndClosed,
  openingBalancesImported,
  creditLimitExceeded,
};
