// SPDX-License-Identifier: MIT
import { contribute, defineError, definePlugin, extensionField } from 'counterbook';
import { Decimal } from 'counterbook/money';
import { contactValidators } from '@counterbook-examples/dummy-core';
import { QUOTE, quoteChecksPoint } from '@counterbook-examples/industry-plugin-example';
import {
  coaTemplatesPoint,
  guaranteeTypesPoint,
  statementParsersPoint,
  taxProvidersPoint,
  withholdingProvidersPoint,
} from 'counterbook/accounting';
import type {
  AccountType,
  ChartOfAccountsTemplate,
  StatementLineDraft,
  TaxParty,
  TaxProvider,
  WithholdingProvider,
} from 'counterbook/accounting';
import { accountRulesPoint, booksPoint } from 'counterbook/ledger';
import {
  identifierTypesPoint,
  PartyIdentifierInvalid,
  payoutMethodTypesPoint,
  validatorsPoint,
} from 'counterbook/party';
import { approvalPredicatesPoint, scopeTypesPoint } from 'counterbook/platform';
import type { ApprovalConditionPredicate, ScopeType } from 'counterbook/platform';
import { scopeDimension } from 'counterbook/platform/accounting';
import { lineChecksPoint } from 'counterbook/procurement';
import { z } from 'zod';

/** Examplestan supplier lines must say how they are taxed, so the bill can be taxed. */
export const ExamplestanTaxCategoryRequired = defineError<{ documentType: string }>(
  'EXAMPLESTAN_TAX_CATEGORY_REQUIRED',
  { status: 422, message: 'Every {documentType} line needs a tax category in Examplestan.' },
);

export const nationalId = z.string().regex(/^EX-\d{6}$/, 'examplestan.national_id_format');

export function examplestanTaxNumberProblem(value: string): string | undefined {
  if (!/^\d{9}$/.test(value)) return 'examplestan.tax_number_format';
  const digits = value.split('').map(Number);
  const weighted = digits.slice(0, 8).reduce((sum, d, i) => sum + d * (i + 1), 0);
  return weighted % 10 === digits[8] ? undefined : 'examplestan.tax_number_checksum';
}

export const mobileWallet = z
  .object({ provider: z.enum(['expay', 'walletx']), msisdn: z.string().regex(/^\+999\d{7}$/) })
  .strict();

const group = (key: string, code: string, name: string, type: AccountType) => ({
  key,
  code,
  name,
  type,
  isGroup: true,
});

export const examplestanChart: ChartOfAccountsTemplate = {
  id: 'examplestan-standard',
  label: 'Examplestan standard chart of accounts',
  accounts: [
    group('assets', '1000', 'Assets', 'asset'),
    {
      key: 'bank',
      code: '1010',
      name: 'Bank',
      type: 'asset',
      subtype: 'bank',
      parentKey: 'assets',
    },
    {
      key: 'cash',
      code: '1020',
      name: 'Cash on hand',
      type: 'asset',
      subtype: 'cash',
      parentKey: 'assets',
    },
    {
      key: 'pettyCash',
      code: '1030',
      name: 'Petty cash',
      type: 'asset',
      subtype: 'cash',
      parentKey: 'assets',
    },
    {
      key: 'chequesInHand',
      code: '1040',
      name: 'Cheques in hand',
      type: 'asset',
      subtype: 'chequeClearing',
      parentKey: 'assets',
    },
    {
      key: 'receivables',
      code: '1100',
      name: 'Trade receivables',
      type: 'asset',
      subtype: 'receivable',
      parentKey: 'assets',
    },
    {
      key: 'unbilled',
      code: '1150',
      name: 'Unbilled revenue',
      type: 'asset',
      subtype: 'otherCurrentAsset',
      parentKey: 'assets',
    },
    {
      key: 'retentionReceivable',
      code: '1200',
      name: 'Retention receivable',
      type: 'asset',
      subtype: 'retention',
      partyRole: 'customer',
      parentKey: 'assets',
    },
    {
      key: 'vatInput',
      code: '1300',
      name: 'Input VAT',
      type: 'asset',
      subtype: 'tax',
      parentKey: 'assets',
    },
    {
      key: 'supplierAdvances',
      code: '1400',
      name: 'Advances to suppliers',
      type: 'asset',
      subtype: 'advance',
      partyRole: 'supplier',
      parentKey: 'assets',
    },
    {
      key: 'equipment',
      code: '1500',
      name: 'Equipment',
      type: 'asset',
      subtype: 'fixedAsset',
      parentKey: 'assets',
    },
    {
      key: 'stock',
      code: '1600',
      name: 'Stock',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    {
      key: 'stockInTransit',
      code: '1610',
      name: 'Stock in transit',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    {
      key: 'siteStock',
      code: '1620',
      name: 'Site stores',
      type: 'asset',
      subtype: 'stock',
      parentKey: 'assets',
    },
    group('liabilities', '2000', 'Liabilities', 'liability'),
    {
      key: 'payables',
      code: '2100',
      name: 'Trade payables',
      type: 'liability',
      subtype: 'payable',
      parentKey: 'liabilities',
    },
    {
      key: 'chequesIssued',
      code: '2150',
      name: 'Cheques issued',
      type: 'liability',
      subtype: 'chequeClearing',
      parentKey: 'liabilities',
    },
    {
      key: 'receivedNotBilled',
      code: '2160',
      name: 'Goods received not invoiced',
      type: 'liability',
      subtype: 'goodsReceivedNotInvoiced',
      parentKey: 'liabilities',
    },
    {
      key: 'vatOutput',
      code: '2200',
      name: 'Output VAT',
      type: 'liability',
      subtype: 'tax',
      parentKey: 'liabilities',
    },
    {
      key: 'withholdingPayable',
      code: '2250',
      name: 'Withholding tax payable',
      type: 'liability',
      subtype: 'withholding',
      parentKey: 'liabilities',
    },
    {
      key: 'payroll',
      code: '2300',
      name: 'Payroll liabilities',
      type: 'liability',
      subtype: 'currentLiability',
      parentKey: 'liabilities',
    },
    {
      key: 'customerDeposits',
      code: '2400',
      name: 'Customer deposits',
      type: 'liability',
      subtype: 'advance',
      partyRole: 'customer',
      parentKey: 'liabilities',
    },
    {
      key: 'retentionPayable',
      code: '2450',
      name: 'Retention payable',
      type: 'liability',
      subtype: 'retention',
      partyRole: 'supplier',
      parentKey: 'liabilities',
    },
    group('equity', '3000', 'Equity', 'equity'),
    {
      key: 'capital',
      code: '3100',
      name: 'Share capital',
      type: 'equity',
      subtype: 'equity',
      parentKey: 'equity',
    },
    {
      key: 'retained',
      code: '3200',
      name: 'Retained earnings',
      type: 'equity',
      subtype: 'retainedEarnings',
      parentKey: 'equity',
    },
    {
      key: 'openingBalance',
      code: '3900',
      name: 'Opening balance equity',
      type: 'equity',
      subtype: 'openingBalanceEquity',
      parentKey: 'equity',
    },
    group('income', '4000', 'Income', 'income'),
    {
      key: 'sales',
      code: '4100',
      name: 'Sales',
      type: 'income',
      subtype: 'income',
      parentKey: 'income',
    },
    {
      key: 'otherIncome',
      code: '4900',
      name: 'Other income',
      type: 'income',
      subtype: 'otherIncome',
      parentKey: 'income',
    },
    group('expenses', '5000', 'Expenses', 'expense'),
    {
      key: 'costOfSales',
      code: '5100',
      name: 'Cost of sales',
      type: 'expense',
      subtype: 'costOfSales',
      parentKey: 'expenses',
    },
    {
      key: 'salaries',
      code: '5200',
      name: 'Salaries',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'rent',
      code: '5300',
      name: 'Rent',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'materials',
      code: '5400',
      name: 'Materials consumed',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'priceVariance',
      code: '5450',
      name: 'Purchase price variance',
      type: 'expense',
      subtype: 'priceVariance',
      parentKey: 'expenses',
    },
    {
      key: 'stockAdjustments',
      code: '5500',
      name: 'Stock adjustments',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'wastage',
      code: '5600',
      name: 'Wastage',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
    {
      key: 'badDebts',
      code: '5800',
      name: 'Bad debts',
      type: 'expense',
      subtype: 'otherExpense',
      parentKey: 'expenses',
    },
    {
      key: 'rounding',
      code: '5900',
      name: 'Rounding',
      type: 'expense',
      subtype: 'rounding',
      parentKey: 'expenses',
    },
  ],
  mappings: {
    'ar.default': 'receivables',
    'ap.default': 'payables',
    'tax.output.default': 'vatOutput',
    'tax.input.default': 'vatInput',
    rounding: 'rounding',
    retainedEarnings: 'retained',
    openingBalanceEquity: 'openingBalance',
    'writeOff.receivable': 'badDebts',
    'cheque.inHand': 'chequesInHand',
    'cheque.issued': 'chequesIssued',
    'retention.receivable': 'retentionReceivable',
    'retention.payable': 'retentionPayable',
    'advance.received': 'customerDeposits',
    'advance.paid': 'supplierAdvances',
    'withholding.payable': 'withholdingPayable',
    'inventory.stock': 'stock',
    'inventory.inTransit': 'stockInTransit',
    'inventory.consumption': 'materials',
    'inventory.adjustment': 'stockAdjustments',
    'inventory.wastage': 'wastage',
    'procurement.goodsReceivedNotInvoiced': 'receivedNotBilled',
    'procurement.priceVariance': 'priceVariance',
  },
};

export const EXAMPLESTAN_TAX_RATES: Readonly<Record<string, string>> = {
  standard: '12',
  reduced: '5',
};

export function roundToFive(value: Decimal): bigint {
  return BigInt(value.div(5).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(5).toFixed(0));
}

function hasTin(party: TaxParty): boolean {
  return party.taxIdentifiers.some((i) => i.type === 'examplestan-tin');
}

export const examplestanSalesTax: TaxProvider = {
  id: 'examplestan-sales-tax',
  description:
    'Examplestan sales tax: standard 12 %, reduced 5 %, rounded half up to 5 minor units',
  calculate: (_ctx, req) =>
    Promise.resolve({
      providerVersion: 'examplestan-sales-tax/2026.1',
      lines: req.lines.map((line) => {
        const rate = EXAMPLESTAN_TAX_RATES[line.taxCategory ?? ''];
        if (!rate) return { lineId: line.lineId, taxes: [] };
        const amount = new Decimal(line.amount.toString());
        const tax = req.pricesIncludeTax
          ? roundToFive(amount.mul(rate).div(new Decimal(rate).add(100)))
          : roundToFive(amount.mul(rate).div(100));
        return {
          lineId: line.lineId,
          taxes: [
            {
              code: `XS-VAT-${line.taxCategory ?? ''}`,
              rate,
              base: req.pricesIncludeTax ? line.amount - tax : line.amount,
              amount: tax,
              account: {
                mapping: req.side === 'sales' ? 'tax.output.default' : 'tax.input.default',
              },
              recoverable: req.side === 'sales' || hasTin(req.party),
              inclusive: req.pricesIncludeTax,
            },
          ],
        };
      }),
    }),
};

export const examplestanWithholding: WithholdingProvider = {
  id: 'examplestan-withholding',
  description: 'Examplestan withholding on supplier payments: 5 % of net with a TIN, 10 % without',
  calculate: (_ctx, req) => {
    if (req.stage !== 'payment' || req.side !== 'purchase') {
      return Promise.resolve({ providerVersion: 'examplestan-withholding/2026.1', lines: [] });
    }
    const rate = hasTin(req.party) ? '5' : '10';
    return Promise.resolve({
      providerVersion: 'examplestan-withholding/2026.1',
      lines: (req.allocations ?? [])
        .map((a) => {
          const base =
            a.gross === 0n
              ? 0n
              : BigInt(
                  new Decimal(a.net.toString())
                    .mul(a.amount.toString())
                    .div(a.gross.toString())
                    .toFixed(0),
                );
          return {
            code: 'XS-WHT',
            rate,
            base,
            amount: roundToFive(new Decimal(base.toString()).mul(rate).div(100)),
            account: { mapping: 'withholding.payable' },
            documentId: a.documentId,
          };
        })
        .filter((l) => l.amount > 0n),
    });
  },
};

function examplestanCsvField(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  return trimmed;
}

export function parseExamplestanStatement(bytes: Uint8Array): StatementLineDraft[] {
  const text = new TextDecoder()
    .decode(bytes)
    .replace(/^\uFEFF/, '')
    .trim();
  const [header, ...rows] = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (
    header?.replaceAll(' ', '').toLowerCase() !==
    'date,amount,description,reference,counterparty,externalid'
  ) {
    throw new Error('examplestan.statement_header');
  }
  return rows.map((line) => {
    const [date, amount, description, reference, counterparty, externalId] = line
      .split(',')
      .map(examplestanCsvField);
    return {
      date: date ?? '',
      amount: BigInt(amount ?? '0'),
      description: description ?? '',
      ...(reference ? { reference } : {}),
      ...(counterparty ? { counterparty } : {}),
      ...(externalId ? { externalId } : {}),
    };
  });
}

export interface ExamplestanOptions {
  /** Quotes above this amount (minor units) wait for approval; 50,000.00 by default. */
  readonly holdQuotesAbove?: bigint;
  /**
   * Declares the `branch` scope type and its accounting dimension. Needs
   * `counterbook/platform` installed.
   */
  readonly branches?: boolean;
}

/**
 * An approval condition: true when the document posts on an Examplestan weekend
 * day (Friday or Saturday), when offices are closed and postings need a second look.
 */
export const examplestanWeekendPosting: ApprovalConditionPredicate = {
  id: 'examplestan.weekendPosting',
  params: z.object({}),
  evaluate: (_ctx, subject) => {
    const day = new Date(`${subject.postingDate}T00:00:00Z`).getUTCDay();
    return Promise.resolve(day === 5 || day === 6);
  },
};

/** Examplestan businesses are organised by branch: one scope type, also a dimension. */
export const EXAMPLESTAN_BRANCH: ScopeType = {
  type: 'branch',
  label: 'examplestan.branch',
  parents: [],
  asDimension: true,
};

export const EXAMPLESTAN_QUOTE_HOLD = 'examplestan.quote_above_limit';

export function examplestanPack(options: ExamplestanOptions = {}) {
  const holdQuotesAbove = options.holdQuotesAbove ?? 5_000_000n;
  return definePlugin({
    id: 'examplestan-pack',
    version: '0.1.0',
    dependsOn: {
      dummy: '^0.1.0',
      ledger: '>=0.0.0',
      party: '>=0.0.0',
      accounting: '>=0.0.0',
      procurement: '>=0.0.0',
      'events-agency': '>=0.0.0',
      ...(options.branches ? { platform: '>=0.0.0' } : {}),
    },
    extensionFields: [
      extensionField({
        entity: 'dummy.contact',
        key: 'nationalId',
        schema: nationalId.optional(),
        pii: true,
      }),
      extensionField({
        entity: 'dummy.contact',
        key: 'region',
        schema: z.enum(['north', 'south']).optional(),
      }),
    ],
    contributes: [
      ...(options.branches
        ? [
            contribute(scopeTypesPoint, EXAMPLESTAN_BRANCH),
            scopeDimension(EXAMPLESTAN_BRANCH),
            contribute(approvalPredicatesPoint, examplestanWeekendPosting),
          ]
        : []),
      contribute(identifierTypesPoint, {
        id: 'examplestan-tin',
        country: 'XS',
        description: 'Examplestan taxpayer identification number',
        unique: true,
        normalize: (value) => value.replace(/[\s-]/g, ''),
        validate: examplestanTaxNumberProblem,
      }),
      contribute(payoutMethodTypesPoint, {
        id: 'examplestan-mobile-wallet',
        details: mobileWallet,
        mask: (details) => {
          const d = mobileWallet.parse(details);
          return `${d.provider} ••••${d.msisdn.slice(-4)}`;
        },
      }),
      contribute(validatorsPoint, {
        id: 'examplestan.supplier-tin',
        check: (_ctx, { party }) =>
          party.kind === 'organization' &&
          party.roles.some((r) => r.role === 'supplier') &&
          party.addressCountries.includes('XS') &&
          !party.taxIdentifierTypes.includes('examplestan-tin')
            ? Promise.reject(
                new PartyIdentifierInvalid({
                  type: 'examplestan-tin',
                  reason: 'examplestan.supplier_tin_required',
                }),
              )
            : Promise.resolve(),
      }),
      contribute(booksPoint, {
        id: 'examplestan-statistics',
        description: 'Statistical book for the Examplestan census of employees per region',
        metadata: { transaction: z.object({ census: z.string() }) },
      }),
      contribute(accountRulesPoint, {
        book: 'examplestan-statistics',
        pattern: 'headcount:region:*',
        bounds: { min: 0n },
      }),
      contribute(accountRulesPoint, {
        book: 'examplestan-statistics',
        pattern: 'cash:petty:*',
        bounds: { min: 0n },
      }),
      contribute(guaranteeTypesPoint, {
        id: 'examplestan-customs',
        label: 'Examplestan customs guarantee',
      }),
      contribute(coaTemplatesPoint, examplestanChart),
      contribute(taxProvidersPoint, examplestanSalesTax),
      contribute(withholdingProvidersPoint, examplestanWithholding),
      contribute(lineChecksPoint, {
        id: 'examplestan.supplier-tax-category',
        check: (_ctx, line) =>
          line.documentType === 'procurement.order' && !line.taxCategory
            ? Promise.reject(
                new ExamplestanTaxCategoryRequired({ documentType: line.documentType }),
              )
            : Promise.resolve(),
      }),
      // A pack extends an industry plugin's own approval point.
      contribute(quoteChecksPoint, {
        id: 'examplestan.quote-limit',
        documentTypes: [QUOTE],
        check: (_ctx, subject) =>
          Promise.resolve(
            subject.amount > holdQuotesAbove
              ? { decision: 'hold' as const, reason: EXAMPLESTAN_QUOTE_HOLD }
              : { decision: 'proceed' as const },
          ),
      }),
      contribute(statementParsersPoint, {
        id: 'examplestan-csv',
        label: 'Examplestan statement CSV',
        parse: parseExamplestanStatement,
      }),
      contribute(contactValidators, {
        validate: ({ customFields }) => {
          const own = (
            customFields as { 'examplestan-pack'?: { region?: string; nationalId?: string } }
          )['examplestan-pack'];
          return own?.region === 'south' && !own.nationalId
            ? ['examplestan.national_id_required']
            : [];
        },
      }),
    ],
  });
}
