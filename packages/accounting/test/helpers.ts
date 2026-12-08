// SPDX-License-Identifier: MIT
import {
  contribute,
  defineError,
  defineEvent,
  definePlugin,
  defineService,
} from '@counterbook/core';
import type { CallContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { eventLog } from '@counterbook/core/schema';
import { ledger } from '@counterbook/ledger';
import { party } from '@counterbook/party';
import {
  createTestCore,
  systemActor,
  testAuthorizer,
  testCallContext,
} from '@counterbook/test-utils';
import type { TestCore } from '@counterbook/test-utils';
import { and, asc, eq, like } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounting,
  accountingRef,
  accountSubtypesPoint,
  coaTemplatesPoint,
  definePostingRule,
  dimensionsPoint,
  mappingKeysPoint,
  postingRulesPoint,
  submissionChecksPoint,
  taxProvidersPoint,
  withholdingProvidersPoint,
} from '../src/index.js';
import type {
  AccountingOptions,
  AccountRef,
  ChartOfAccountsTemplate,
  TaxProvider,
  WithholdingProvider,
} from '../src/index.js';

export const Vetoed = defineError<{ reason: string }>('TEST_SUBMIT_VETOED', { status: 422 });

export const SITES = ['north', 'south', 'east'];

export const testTemplate: ChartOfAccountsTemplate = {
  id: 'test-coa',
  label: 'Test chart',
  accounts: [
    { key: 'assets', code: '1000', name: 'Assets', type: 'asset', isGroup: true },
    {
      key: 'bank',
      code: '1100',
      name: 'Bank',
      type: 'asset',
      subtype: 'bank',
      parentKey: 'assets',
    },
    {
      key: 'cash',
      code: '1110',
      name: 'Cash',
      type: 'asset',
      subtype: 'cash',
      parentKey: 'assets',
    },
    {
      key: 'ar',
      code: '1200',
      name: 'Receivables',
      type: 'asset',
      subtype: 'receivable',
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
      key: 'accDep',
      code: '1510',
      name: 'Accumulated depreciation',
      type: 'asset',
      subtype: 'accumulatedDepreciation',
      parentKey: 'assets',
    },
    { key: 'liabilities', code: '2000', name: 'Liabilities', type: 'liability', isGroup: true },
    {
      key: 'ap',
      code: '2100',
      name: 'Payables',
      type: 'liability',
      subtype: 'payable',
      parentKey: 'liabilities',
    },
    {
      key: 'tax',
      code: '2200',
      name: 'Tax payable',
      type: 'liability',
      subtype: 'tax',
      parentKey: 'liabilities',
    },
    {
      key: 'loan',
      code: '2500',
      name: 'Loan',
      type: 'liability',
      subtype: 'longTermLiability',
      parentKey: 'liabilities',
    },
    { key: 'equity', code: '3000', name: 'Equity', type: 'equity', isGroup: true },
    {
      key: 'capital',
      code: '3100',
      name: 'Capital',
      type: 'equity',
      subtype: 'equity',
      parentKey: 'equity',
    },
    {
      key: 're',
      code: '3200',
      name: 'Retained earnings',
      type: 'equity',
      subtype: 'retainedEarnings',
      parentKey: 'equity',
    },
    { key: 'income', code: '4000', name: 'Income', type: 'income', isGroup: true },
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
      code: '4200',
      name: 'Other income',
      type: 'income',
      subtype: 'otherIncome',
      parentKey: 'income',
    },
    { key: 'expenses', code: '5000', name: 'Expenses', type: 'expense', isGroup: true },
    {
      key: 'rent',
      code: '5100',
      name: 'Rent',
      type: 'expense',
      subtype: 'expense',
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
      key: 'depreciation',
      code: '5300',
      name: 'Depreciation',
      type: 'expense',
      subtype: 'expense',
      parentKey: 'expenses',
    },
  ],
  mappings: {
    'ar.default': 'ar',
    'ap.default': 'ap',
    retainedEarnings: 're',
    'test.revenue': 'sales',
  },
};

export const saleRecorded = defineEvent({
  type: 'accounting-test.sale.recorded',
  version: 1,
  schema: z.object({ saleId: z.string(), amount: z.string(), date: z.string(), site: z.string() }),
});

const testServices = {
  recordSale: defineService({
    input: z.object({ saleId: z.uuid(), amount: z.string(), date: z.string(), site: z.string() }),
    output: z.object({ ok: z.boolean() }),
    permission: 'accounting-test.sale',
    kind: 'mutation',
    async handler(input, ctx) {
      await ctx.emit(saleRecorded, input);
      return { ok: true };
    },
  }),
};

export const heldBy = { amountAbove: 1_000_000n };

function halfEven(value: Decimal): bigint {
  return BigInt(value.toFixed(0));
}

export const testTaxProvider: TaxProvider = {
  id: 'test-tax',
  description: 'Test tax: 15 % on standard, service and blocked lines',
  calculate: (_ctx, req) =>
    Promise.resolve({
      providerVersion: 'test-tax/1',
      lines: req.lines.map((l) => {
        if (!['standard', 'service', 'blocked'].includes(l.taxCategory ?? '')) {
          return { lineId: l.lineId, taxes: [] };
        }
        const amount = new Decimal(l.amount.toString());
        const tax = req.pricesIncludeTax
          ? halfEven(amount.mul(15).div(115))
          : halfEven(amount.mul(15).div(100));
        return {
          lineId: l.lineId,
          taxes: [
            {
              code: 'VAT15',
              rate: '15',
              base: req.pricesIncludeTax ? l.amount - tax : l.amount,
              amount: tax,
              account: {
                mapping: req.side === 'sales' ? 'tax.output.default' : 'tax.input.default',
              },
              recoverable: l.taxCategory !== 'blocked',
              inclusive: req.pricesIncludeTax,
            },
          ],
        };
      }),
    }),
};

export const testWithholdingProvider: WithholdingProvider = {
  id: 'test-wh',
  description: 'Test withholding: 2 % on sales service lines, 5 % of net when paying suppliers',
  calculate: (_ctx, req) => {
    if (req.stage === 'document') {
      return Promise.resolve({
        providerVersion: 'test-wh/1',
        lines:
          req.side === 'sales'
            ? (req.lines ?? [])
                .filter((l) => l.taxCategory === 'service')
                .map((l) => ({
                  code: 'WHT2',
                  rate: '2',
                  base: l.amount,
                  amount: halfEven(new Decimal(l.amount.toString()).mul(2).div(100)),
                  account: { mapping: 'withholding.receivable' },
                  lineId: l.lineId,
                }))
            : [],
      });
    }
    return Promise.resolve({
      providerVersion: 'test-wh/1',
      lines:
        req.side === 'purchase'
          ? (req.allocations ?? [])
              .map((a) => {
                const base =
                  a.gross === 0n
                    ? 0n
                    : halfEven(
                        new Decimal(a.net.toString())
                          .mul(a.amount.toString())
                          .div(a.gross.toString()),
                      );
                return {
                  code: 'WHT5',
                  rate: '5',
                  base,
                  amount: halfEven(new Decimal(base.toString()).mul(5).div(100)),
                  account: { mapping: 'withholding.payable' },
                  documentId: a.documentId,
                };
              })
              .filter((l) => l.amount > 0n)
          : [],
    });
  },
};

export function testPlugins(
  options: {
    accounting?: AccountingOptions;
    denied?: (permission: string, userId: string) => boolean;
  } = {},
) {
  return [
    ledger({ autoRollup: false, books: { gl: { rollupDimensions: ['project'] } } }),
    party(),
    accounting(options.accounting),
    definePlugin({
      id: 'accounting-test',
      version: '0.0.0',
      dependsOn: { accounting: '*' },
      services: testServices,
      events: { saleRecorded },
      permissions: [{ id: 'accounting-test.sale' }],
      hooks: [
        {
          target: 'accounting.submitDocument',
          when: 'before',
          handler: async (input, ctx) => {
            const ref = input as { documentType: 'accounting.journal'; id: string };
            const doc = await ctx.plugin(accountingRef).getDocument(ref);
            const description = doc.description;
            if (description === 'VETO') throw new Vetoed({ reason: ref.documentType });
            return undefined;
          },
        },
      ],
      contributes: [
        contribute(coaTemplatesPoint, testTemplate),
        contribute(taxProvidersPoint, testTaxProvider),
        contribute(withholdingProvidersPoint, testWithholdingProvider),
        contribute(mappingKeysPoint, { key: 'test.revenue', subtypes: ['income'] }),
        contribute(accountSubtypesPoint, {
          id: 'testDeferred',
          types: ['liability'],
          cashFlowCategory: 'operating',
        }),
        contribute(dimensionsPoint, {
          key: 'site',
          label: 'test.site',
          validate: (_ctx, values) => Promise.resolve(values.filter((v) => !SITES.includes(v))),
          list: () => Promise.resolve(SITES.map((s) => ({ value: s, label: s }))),
        }),
        contribute(
          postingRulesPoint,
          definePostingRule<{ amount: string; date: string; site: string }>({
            id: 'accounting-test.cashSale',
            source: 'accounting-test.cashSale',
            build: (_ctx, p) =>
              Promise.resolve({
                postingDate: p.date,
                description: 'Cash sale',
                dimensions: { site: p.site },
                source: { type: 'accounting-test.cashSale', id: p.date },
                lines: [
                  { account: { code: '1110' }, amount: BigInt(p.amount) },
                  { account: { mapping: 'test.revenue' }, amount: -BigInt(p.amount) },
                ],
              }),
          }),
        ),
        contribute(
          postingRulesPoint,
          definePostingRule<z.output<typeof saleRecorded.schema>>({
            id: 'accounting-test.saleRecorded',
            source: saleRecorded,
            when: (p) => p.amount !== '0',
            build: (_ctx, p, h) =>
              Promise.resolve({
                postingDate: p.date,
                dimensions: { site: p.site },
                source: { type: 'accounting-test.sale', id: p.saleId },
                lines: h
                  .allocate(BigInt(p.amount), [1, 1])
                  .map((part, i): { account: AccountRef; amount: bigint } => ({
                    account: { code: i === 0 ? '1100' : '1110' },
                    amount: part,
                  }))
                  .concat([{ account: { mapping: 'test.revenue' }, amount: -BigInt(p.amount) }]),
              }),
          }),
        ),
        contribute(submissionChecksPoint, {
          id: 'accounting-test.large',
          documentTypes: ['accounting.journal', 'accounting.salesInvoice'],
          check: (_ctx, subject) =>
            Promise.resolve(
              subject.amount > heldBy.amountAbove
                ? { decision: 'hold', reason: 'large' }
                : { decision: 'proceed' },
            ),
        }),
        contribute(submissionChecksPoint, {
          id: 'accounting-test.second',
          documentTypes: ['accounting.journal'],
          check: (_ctx, subject) =>
            Promise.resolve(
              subject.amount === heldBy.amountAbove + 1n
                ? { decision: 'hold', reason: 'second' }
                : { decision: 'proceed' },
            ),
        }),
      ],
    }),
    testAuthorizer((permission, actor) =>
      actor.type === 'user' && options.denied ? !options.denied(permission, actor.userId) : true,
    ),
  ] as const;
}

export type Plugins = ReturnType<typeof testPlugins>;
export type T = TestCore<Plugins>;

export const CLERK = 'clerk';
export const clerkDenied = (permission: string, userId: string) =>
  userId === CLERK &&
  [
    'accounting.period.adjust',
    'accounting.period.reopenHard',
    'accounting.backdate',
    'accounting.setup',
    'accounting.creditLimit.override',
    'accounting.purchaseBill.write',
  ].includes(permission);

export async function setup(
  options: { accounting?: AccountingOptions; poolSize?: number } = {},
): Promise<T> {
  return createTestCore({
    plugins: testPlugins({
      ...(options.accounting ? { accounting: options.accounting } : {}),
      denied: clerkDenied,
    }),
    poolSize: options.poolSize ?? 10,
  });
}

export function clerk(ctx: CallContext): CallContext {
  return { ...ctx, actor: { type: 'user', userId: CLERK } };
}

export function system(ctx: CallContext): CallContext {
  return { ...ctx, actor: systemActor('test') };
}

export interface Org {
  readonly ctx: CallContext;
  readonly acct: Record<string, string>;
  readonly periods: { id: string; number: number; startDate: string; state: string }[];
}

export const BASE_SETTINGS = {
  functionalCurrency: 'USD',
  currencyPrecision: 2,
  timezone: 'UTC',
  fiscalYearStart: { month: 1, day: 1 },
  creditLimitPolicy: 'off',
} as const;

export interface SettingsOptions {
  backdateLimitDays?: number;
  maxFutureDays?: number;
  creditLimitPolicy?: 'off' | 'warn' | 'block';
  taxProviderId?: string;
  withholdingProviderId?: string;
}

export async function newOrg(t: T, options: SettingsOptions = {}): Promise<Org> {
  const ctx = testCallContext();
  await t.core.api.accounting.setup({ ...BASE_SETTINGS, ...options }, ctx);
  const fy = await t.core.api.accounting.createFiscalYear(
    { code: 'FY26', startDate: '2026-01-01', layout: 'monthly' },
    ctx,
  );
  const applied = await t.core.api.accounting.applyCoaTemplate({ templateId: 'test-coa' }, ctx);
  const acct: Record<string, string> = {};
  for (const a of applied.accounts) acct[a.code] = a.id;
  return { ctx, acct, periods: fy.periods };
}

export interface LineSpec {
  readonly code: string;
  readonly dr?: bigint;
  readonly cr?: bigint;
  readonly party?: string;
  readonly dimensions?: Record<string, string>;
  readonly memo?: string;
}

export function lines(specs: readonly LineSpec[]) {
  return specs.map((s) => ({
    account: { code: s.code },
    ...(s.dr ? { debit: s.dr } : {}),
    ...(s.cr ? { credit: s.cr } : {}),
    ...(s.party ? { party: { id: s.party } } : {}),
    ...(s.dimensions ? { dimensions: s.dimensions } : {}),
    ...(s.memo ? { memo: s.memo } : {}),
  }));
}

export async function postJournal(
  t: T,
  ctx: CallContext,
  input: {
    date: string;
    lines: readonly LineSpec[];
    kind?: 'journal' | 'contra' | 'adjustment';
    description?: string;
    dimensions?: Record<string, string>;
  },
) {
  const draft = await t.core.api.accounting.createJournal(
    {
      kind: input.kind ?? 'journal',
      postingDate: input.date,
      currency: 'USD',
      lines: lines(input.lines),
      ...(input.description ? { description: input.description } : {}),
      ...(input.dimensions ? { dimensions: input.dimensions } : {}),
    },
    ctx,
  );
  return t.core.api.accounting.submitDocument(
    { documentType: draft.documentType as 'accounting.journal', id: draft.id },
    ctx,
  );
}

export async function rollup(t: T, ctx: CallContext): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await t.core.api.ledger.rollup({}, system(ctx));
    const lag = await t.core.api.ledger.lag({}, system(ctx));
    if (lag.postings === 0) return;
  }
}

const TRADE_ACCOUNTS = [
  {
    code: '1120',
    name: 'Cheques in hand',
    type: 'asset',
    subtype: 'chequeClearing',
    parentCode: '1000',
    mapping: 'cheque.inHand',
  },
  {
    code: '1250',
    name: 'Input tax',
    type: 'asset',
    subtype: 'tax',
    parentCode: '1000',
    mapping: 'tax.input.default',
  },
  {
    code: '1260',
    name: 'Tax withheld by customers',
    type: 'asset',
    subtype: 'withholding',
    parentCode: '1000',
    mapping: 'withholding.receivable',
  },
  {
    code: '1300',
    name: 'Retention receivable',
    type: 'asset',
    subtype: 'retention',
    partyRole: 'customer',
    parentCode: '1000',
    mapping: 'retention.receivable',
  },
  {
    code: '1400',
    name: 'Advances to suppliers',
    type: 'asset',
    subtype: 'advance',
    partyRole: 'supplier',
    parentCode: '1000',
    mapping: 'advance.paid',
  },
  {
    code: '2150',
    name: 'Cheques issued',
    type: 'liability',
    subtype: 'chequeClearing',
    parentCode: '2000',
    mapping: 'cheque.issued',
  },
  {
    code: '2250',
    name: 'Withholding payable',
    type: 'liability',
    subtype: 'withholding',
    parentCode: '2000',
    mapping: 'withholding.payable',
  },
  {
    code: '2300',
    name: 'Retention payable',
    type: 'liability',
    subtype: 'retention',
    partyRole: 'supplier',
    parentCode: '2000',
    mapping: 'retention.payable',
  },
  {
    code: '2400',
    name: 'Customer advances',
    type: 'liability',
    subtype: 'advance',
    partyRole: 'customer',
    parentCode: '2000',
    mapping: 'advance.received',
  },
  {
    code: '5400',
    name: 'Bad debts',
    type: 'expense',
    subtype: 'expense',
    parentCode: '5000',
    mapping: 'writeOff.receivable',
  },
] as const;

export async function tradeOrg(t: T, options: SettingsOptions = {}): Promise<Org> {
  const org = await newOrg(t, options);
  const api = t.core.api.accounting;
  for (const { mapping, ...input } of TRADE_ACCOUNTS) {
    const created = await api.createAccount(input, org.ctx);
    org.acct[input.code] = created.id;
    await api.setDefaultAccount({ key: mapping, accountId: created.id }, org.ctx);
  }
  const mappings: [string, string][] = [
    ['tax.output.default', '2200'],
    ['writeOff.payable', '4200'],
  ];
  for (const [key, code] of mappings) {
    await api.setDefaultAccount({ key, accountId: org.acct[code] ?? '' }, org.ctx);
  }
  return org;
}

export async function customer(
  t: T,
  ctx: CallContext,
  terms: { paymentTermsDays?: number; creditLimit?: string } = {},
  name = 'Customer',
) {
  return t.core.api.party.create(
    { kind: 'organization', displayName: name, roles: [{ role: 'customer', terms }] },
    ctx,
  );
}

export async function supplier(
  t: T,
  ctx: CallContext,
  terms: { paymentTermsDays?: number } = {},
  name = 'Supplier',
) {
  return t.core.api.party.create(
    { kind: 'organization', displayName: name, roles: [{ role: 'supplier', terms }] },
    ctx,
  );
}

export async function eventLogs(t: T, organizationId: string, prefix: string) {
  return t.db
    .select({ type: eventLog.type, payload: eventLog.payload })
    .from(eventLog)
    .where(and(eq(eventLog.organizationId, organizationId), like(eventLog.type, `${prefix}%`)))
    .orderBy(asc(eventLog.sequenceNo));
}

export async function legs(
  t: T,
  ctx: CallContext,
  reference: string,
  names: Record<string, string>,
): Promise<Record<string, bigint>> {
  const tx = await t.core.api.ledger.getTransactionByReference({ book: 'gl', reference }, ctx);
  const label = new Map<string, string>(Object.entries(names).map(([k, v]) => [v, k]));
  const out: Record<string, bigint> = {};
  for (const e of tx?.entries ?? []) {
    const key = e.account
      .split(':')
      .map((part) => label.get(part) ?? part)
      .join(':');
    out[key] = (out[key] ?? 0n) + e.amount;
  }
  return out;
}
