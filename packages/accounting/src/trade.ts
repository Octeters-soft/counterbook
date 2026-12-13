// SPDX-License-Identifier: MIT
import {
  canonicalJson,
  Conflict,
  defineService,
  NotFound,
  uuidv7,
  ValidationFailed,
} from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal, allocate, boundedDecimal } from '@counterbook/core/money';
import { ledgerRef } from '@counterbook/ledger';
import { partyRef } from '@counterbook/party';
import type { PartyOutput } from '@counterbook/party';
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { accountsByIds, postable, resolveAccount } from './accounts.js';
import type { AccountRow } from './accounts.js';
import { functionalAsset, requireSettings } from './calendar.js';
import { addDays } from './dates.js';
import { assertDimensions } from './dimensions.js';
import { postReference, requireWrite } from './lifecycle.js';
import type { Lifecycle } from './lifecycle.js';
import {
  AccountingCreditLimitExceeded,
  AccountingInvalidState,
  AccountingPartyBlocked,
  AccountingPartyRoleMissing,
  AccountingSubtypeNotAllowed,
  AccountingTaxProviderMissing,
  AccountRefInput,
  Amount,
  creditLimitExceeded,
  CurrencyNotSupported,
  Dimensions,
  IsoDate,
} from './model.js';
import type { AccountRef, JournalDraft, JournalDraftLine, SubmissionSubject } from './model.js';
import { postDraft, resolveDraft } from './posting.js';
import {
  account,
  advanceRecoveryLine,
  DOCUMENT_STATUSES,
  invoiceTaxLine,
  invoiceWithholdingLine,
  payment,
  TRADE_KINDS,
  invoice,
  invoiceLine,
} from './schema.js';
import { calculateTax, calculateWithholding, taxParty } from './tax.js';

export type TradeKind = (typeof TRADE_KINDS)[number];
export type TradeRow = typeof invoice.$inferSelect;
type LineRow = typeof invoiceLine.$inferSelect;
type TaxRow = typeof invoiceTaxLine.$inferSelect;
type WithholdingRow = typeof invoiceWithholdingLine.$inferSelect;
type RecoveryRow = typeof advanceRecoveryLine.$inferSelect;
export type Side = 'sales' | 'purchase';
export type BalanceSide = 'dr' | 'cr';

export interface TradeSpec {
  readonly side: Side;
  readonly item: BalanceSide;
  readonly role: 'customer' | 'supplier';
  readonly control: string;
  readonly retention: string;
  readonly permission: string;
  readonly note: boolean;
}

const sales = {
  side: 'sales',
  role: 'customer',
  control: 'ar.default',
  retention: 'retention.receivable',
  permission: 'accounting.salesInvoice.write',
} as const;
const purchase = {
  side: 'purchase',
  role: 'supplier',
  control: 'ap.default',
  retention: 'retention.payable',
  permission: 'accounting.purchaseBill.write',
} as const;

export const TRADE_SPECS: Record<TradeKind, TradeSpec> = {
  salesInvoice: { ...sales, item: 'dr', note: false },
  salesDebitNote: { ...sales, item: 'dr', note: true },
  salesCreditNote: { ...sales, item: 'cr', note: true },
  purchaseBill: { ...purchase, item: 'cr', note: false },
  purchaseCreditNote: { ...purchase, item: 'cr', note: true },
  purchaseDebitNote: { ...purchase, item: 'dr', note: true },
  retentionRelease: { ...sales, item: 'dr', note: false },
  openingItem: { ...sales, item: 'dr', note: false },
};

export const INVOICE_TYPES = TRADE_KINDS.map((k) => `accounting.${k}` as const);

export const DEFAULT_TRADE_FORMATS: Record<TradeKind, string> = {
  salesInvoice: 'SI-{FY}-{seq:5}',
  salesDebitNote: 'SDN-{FY}-{seq:5}',
  salesCreditNote: 'SCN-{FY}-{seq:5}',
  purchaseBill: 'PB-{FY}-{seq:5}',
  purchaseDebitNote: 'PDN-{FY}-{seq:5}',
  purchaseCreditNote: 'PCN-{FY}-{seq:5}',
  retentionRelease: 'RR-{FY}-{seq:5}',
  openingItem: 'OI-{FY}-{seq:5}',
};

export function isTradeKind(kind: string): kind is TradeKind {
  return (TRADE_KINDS as readonly string[]).includes(kind);
}

/** The open-item side of a document: stored for opening items and retention releases. */
export function balanceSideOf(row: Pick<TradeRow, 'kind' | 'balanceSide'>): BalanceSide {
  return row.balanceSide ?? TRADE_SPECS[row.kind].item;
}

export function sign(side: BalanceSide): bigint {
  return side === 'dr' ? 1n : -1n;
}

export function opposite(side: BalanceSide): BalanceSide {
  return side === 'dr' ? 'cr' : 'dr';
}

/** A quantity or unit price: up to 14 integer and 12 fraction digits. */
const DecimalString = boundedDecimal({ precision: 26, scale: 12 });
/** A rate or percentage: up to 6 integer and 12 fraction digits. */
const RateString = boundedDecimal({ precision: 18, scale: 12 });
const NonNegative = Amount.refine((v) => v >= 0n, 'Must not be negative');
const Positive = Amount.refine((v) => v > 0n, 'Must be positive');
const Ref = z.object({ type: z.string().min(1).max(128), id: z.string().min(1).max(128) });

const TradeLineInput = z
  .object({
    description: z.string().max(500).optional(),
    quantity: DecimalString.optional(),
    unitPrice: DecimalString.optional(),
    discount: NonNegative.optional(),
    amount: NonNegative.optional(),
    account: AccountRefInput,
    taxCategory: z.string().min(1).max(64).optional(),
    dimensions: Dimensions.optional(),
    ref: Ref.optional(),
    customFields: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (l) => l.amount !== undefined || (l.quantity !== undefined && l.unitPrice !== undefined),
    {
      error: 'Give amount, or quantity and unitPrice',
      path: ['amount'],
    },
  );

const ManualTaxLineInput = z.object({
  code: z.string().min(1).max(64),
  account: AccountRefInput,
  amount: Positive,
  rate: RateString.optional(),
  base: NonNegative.optional(),
  lineNo: z.number().int().min(1).optional(),
  recoverable: z.boolean().optional(),
});
type ManualTax = z.output<typeof ManualTaxLineInput>;

const RetentionInput = z
  .object({
    percent: RateString.optional(),
    amount: NonNegative.optional(),
    base: z.enum(['net', 'gross']).optional(),
    account: AccountRefInput.optional(),
  })
  .refine((r) => (r.percent === undefined) !== (r.amount === undefined), 'Give percent or amount')
  .refine((r) => r.percent === undefined || new Decimal(r.percent).lte(100), 'At most 100');

export const TradeFields = z.object({
  partyId: z.uuid(),
  partyRole: z.string().min(1).max(64).optional(),
  controlAccount: AccountRefInput.optional(),
  documentDate: IsoDate,
  postingDate: IsoDate.optional(),
  dueDate: IsoDate.optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  description: z.string().max(2000).optional(),
  externalReference: z.string().max(200).optional(),
  dimensions: Dimensions.optional(),
  source: Ref.optional(),
  pricesIncludeTax: z.boolean().optional(),
  lines: z.array(TradeLineInput).min(1).max(1000),
  taxLines: z.array(ManualTaxLineInput).max(200).optional(),
  retention: RetentionInput.optional(),
  advanceRecoveries: z
    .array(z.object({ paymentId: z.uuid(), amount: Positive }))
    .max(50)
    .optional(),
  originalDocumentId: z.uuid().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});
export type TradeInput = z.output<typeof TradeFields>;

const AmountOutput = z.bigint();

export const InvoiceOutput = z.object({
  documentType: z.string(),
  id: z.string(),
  kind: z.enum(TRADE_KINDS),
  number: z.string().nullable(),
  status: z.enum(DOCUMENT_STATUSES),
  partyId: z.string(),
  partyRole: z.string(),
  controlAccountId: z.string(),
  documentDate: z.string(),
  postingDate: z.string(),
  dueDate: z.string(),
  currency: z.string(),
  description: z.string().nullable(),
  externalReference: z.string().nullable(),
  dimensions: z.record(z.string(), z.string()),
  source: z.object({ type: z.string(), id: z.string() }).nullable(),
  originalDocumentId: z.string().nullable(),
  pricesIncludeTax: z.boolean(),
  taxProviderId: z.string().nullable(),
  taxProviderVersion: z.string().nullable(),
  withholdingProviderId: z.string().nullable(),
  withholdingProviderVersion: z.string().nullable(),
  retention: z
    .object({
      percent: z.string().nullable(),
      amount: AmountOutput,
      base: z.enum(['net', 'gross']),
      accountId: z.string(),
    })
    .nullable(),
  holdReason: z.string().nullable(),
  reversalDate: z.string().nullable(),
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      description: z.string().nullable(),
      quantity: z.string().nullable(),
      unitPrice: z.string().nullable(),
      discount: AmountOutput,
      amount: AmountOutput,
      accountId: z.string(),
      accountCode: z.string(),
      taxCategory: z.string().nullable(),
      dimensions: z.record(z.string(), z.string()),
      ref: z.object({ type: z.string(), id: z.string() }).nullable(),
      customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
    }),
  ),
  taxLines: z.array(
    z.object({
      lineNo: z.number().int(),
      sourceLineNo: z.number().int().nullable(),
      code: z.string(),
      rate: z.string().nullable(),
      base: AmountOutput.nullable(),
      amount: AmountOutput,
      accountId: z.string(),
      recoverable: z.boolean(),
      inclusive: z.boolean(),
      manual: z.boolean(),
    }),
  ),
  withholdingLines: z.array(
    z.object({
      lineNo: z.number().int(),
      sourceLineNo: z.number().int().nullable(),
      code: z.string(),
      rate: z.string().nullable(),
      base: AmountOutput.nullable(),
      amount: AmountOutput,
      accountId: z.string(),
    }),
  ),
  advanceRecoveries: z.array(
    z.object({ lineNo: z.number().int(), paymentId: z.string(), amount: AmountOutput }),
  ),
  totals: z.object({
    net: AmountOutput,
    tax: AmountOutput,
    gross: AmountOutput,
    withholding: AmountOutput,
    retention: AmountOutput,
    advanceRecovered: AmountOutput,
    receivable: AmountOutput,
  }),
  customFields: z.record(z.string(), z.record(z.string(), z.unknown())),
  createdAt: z.date(),
  updatedAt: z.date(),
  submittedAt: z.date().nullable(),
  postedAt: z.date().nullable(),
});
export type InvoiceOutput = z.output<typeof InvoiceOutput>;

export function invalid(path: string, message: string): InstanceType<typeof ValidationFailed> {
  return new ValidationFailed({ issues: [{ path: [path], message, code: 'custom' }] });
}

export async function loadParty(
  ctx: ServiceContext,
  partyId: string,
  role: string,
): Promise<PartyOutput> {
  const [p] = await ctx.plugin(partyRef).getMany({ partyIds: [partyId] });
  if (!p) throw new NotFound({ entity: 'party.party', id: partyId });
  if (p.status === 'blocked') throw new AccountingPartyBlocked({ partyId });
  if (!p.roles.some((r) => r.role === role && r.active)) {
    throw new AccountingPartyRoleMissing({ partyId, role });
  }
  return p;
}

export async function partyAccountFor(
  ctx: ServiceContext,
  ref: AccountRef,
  partyId: string,
  role: string,
  dimensions: Readonly<Record<string, string>>,
): Promise<AccountRow> {
  const row = await resolveAccount(ctx, ref, { partyId, dimensions });
  postable(row);
  if (row.partyRole !== role) {
    throw new AccountingSubtypeNotAllowed({
      subtype: row.subtype ?? '',
      reason: `party_role:${role}`,
    });
  }
  return row;
}

function termsDays(p: PartyOutput, role: string): number {
  const terms = p.roles.find((r) => r.role === role)?.terms as
    { paymentTermsDays?: unknown } | undefined;
  return typeof terms?.paymentTermsDays === 'number' ? terms.paymentTermsDays : 0;
}

function lineAmount(line: z.output<typeof TradeLineInput>): bigint {
  if (line.amount !== undefined) return line.amount;
  const gross = BigInt(
    new Decimal(line.quantity ?? '0').mul(new Decimal(line.unitPrice ?? '0')).toFixed(0),
  );
  const amount = gross - (line.discount ?? 0n);
  if (amount < 0n) throw invalid('lines', 'Discount exceeds the line amount');
  return amount;
}

export async function findTrade(ctx: ServiceContext, id: string): Promise<TradeRow | undefined> {
  const [row] = await ctx.tx
    .select()
    .from(invoice)
    .where(and(eq(invoice.organizationId, ctx.organizationId), eq(invoice.id, id)));
  return row;
}

interface Parts {
  readonly lines: LineRow[];
  readonly taxes: TaxRow[];
  readonly withholding: WithholdingRow[];
  readonly recoveries: RecoveryRow[];
}

async function loadParts(ctx: ServiceContext, id: string): Promise<Parts> {
  const lines = await ctx.tx
    .select()
    .from(invoiceLine)
    .where(eq(invoiceLine.documentId, id))
    .orderBy(asc(invoiceLine.lineNo));
  const taxes = await ctx.tx
    .select()
    .from(invoiceTaxLine)
    .where(eq(invoiceTaxLine.documentId, id))
    .orderBy(asc(invoiceTaxLine.lineNo));
  const withholding = await ctx.tx
    .select()
    .from(invoiceWithholdingLine)
    .where(eq(invoiceWithholdingLine.documentId, id))
    .orderBy(asc(invoiceWithholdingLine.lineNo));
  const recoveries = await ctx.tx
    .select()
    .from(advanceRecoveryLine)
    .where(eq(advanceRecoveryLine.documentId, id))
    .orderBy(asc(advanceRecoveryLine.lineNo));
  return { lines, taxes, withholding, recoveries };
}

export interface TradeTotals {
  net: bigint;
  tax: bigint;
  gross: bigint;
  withholding: bigint;
  retention: bigint;
  advanceRecovered: bigint;
  receivable: bigint;
}

function computeTotals(row: TradeRow, parts: Parts): TradeTotals {
  const inclusive = parts.taxes.filter((t) => t.inclusive).reduce((s, t) => s + t.amount, 0n);
  const net = parts.lines.reduce((s, l) => s + l.amount, 0n) - inclusive;
  const tax = parts.taxes.reduce((s, t) => s + t.amount, 0n);
  const gross = net + tax;
  const withholding = parts.withholding.reduce((s, w) => s + w.amount, 0n);
  let retention = 0n;
  if (row.retention) {
    if (row.retention.amount !== undefined) retention = BigInt(row.retention.amount);
    else {
      const pct = new Decimal(row.retention.percent ?? '0');
      const base = row.retention.base === 'gross' ? gross : net;
      retention = pct.isZero()
        ? 0n
        : pct.eq(100)
          ? base
          : (allocate(base, [pct.toString(), new Decimal(100).sub(pct).toString()])[0] ?? 0n);
    }
  }
  const advanceRecovered = parts.recoveries.reduce((s, r) => s + r.amount, 0n);
  return {
    net,
    tax,
    gross,
    withholding,
    retention,
    advanceRecovered,
    receivable: gross - withholding - retention - advanceRecovered,
  };
}

export async function tradeTotals(ctx: ServiceContext, row: TradeRow): Promise<TradeTotals> {
  return computeTotals(row, await loadParts(ctx, row.id));
}

export interface TradeDraft {
  readonly draft: JournalDraft;
  readonly totals: TradeTotals;
  readonly partyEffect: bigint;
}

async function releaseDraft(
  ctx: ServiceContext,
  row: TradeRow,
  parts: Parts,
  totals: TradeTotals,
): Promise<TradeDraft> {
  if (!row.originalDocumentId) {
    throw invalid('originalDocumentId', 'Retention release needs the retained document');
  }
  const source = await findTrade(ctx, row.originalDocumentId);
  if (!source?.retentionAccountId || source.status !== 'posted') {
    throw invalid('originalDocumentId', 'Not a posted document with retention');
  }
  if (totals.receivable < 0n) {
    throw invalid('amount', 'The release exceeds what the document can carry');
  }
  const item = balanceSideOf(source);
  const o = sign(item);
  const header = row.dimensions;
  const party = (documentId: string) => ({
    id: row.partyId,
    openItem: { side: item, documentId },
  });
  const out: JournalDraftLine[] = [];
  const push = (line: JournalDraftLine) => {
    if (line.amount !== 0n) out.push(line);
  };
  for (const t of parts.taxes) {
    push({
      account: { id: t.accountId },
      amount: -o * t.amount,
      dimensions: header,
      memo: t.code,
    });
  }
  for (const w of parts.withholding) {
    push({
      account: { id: w.accountId },
      amount: o * w.amount,
      dimensions: header,
      memo: w.code,
    });
  }
  push({
    account: { id: source.retentionAccountId },
    amount: -o * totals.net,
    party: party(source.id),
    dimensions: header,
    memo: 'retention release',
  });
  push({
    account: { id: row.controlAccountId },
    amount: o * totals.receivable,
    party: party(row.id),
    dimensions: header,
  });
  return {
    draft: {
      postingDate: row.postingDate,
      ...(row.description ? { description: row.description } : {}),
      dimensions: header,
      source: { type: 'accounting.retentionRelease', id: row.id },
      lines: out,
    },
    totals,
    partyEffect: out.reduce((s, l) => s + (l.party ? l.amount : 0n), 0n),
  };
}

export async function tradeDraft(ctx: ServiceContext, row: TradeRow): Promise<TradeDraft> {
  if (row.kind === 'openingItem') {
    throw invalid('kind', 'Opening items are posted by the opening import');
  }
  const spec = TRADE_SPECS[row.kind];
  const parts = await loadParts(ctx, row.id);
  const totals = computeTotals(row, parts);
  if (row.kind === 'retentionRelease') return releaseDraft(ctx, row, parts, totals);
  if (totals.receivable < 0n) {
    throw invalid('retention', 'Withholding, retention and recoveries exceed the gross amount');
  }
  const o = sign(spec.item);
  const header = row.dimensions;
  const dimsOf = new Map(parts.lines.map((l) => [l.lineNo, { ...header, ...l.dimensions }]));
  const nonRecoverable = (t: TaxRow) =>
    spec.side === 'purchase' && !t.recoverable && t.sourceLineNo !== null;
  const out: JournalDraftLine[] = [];
  const push = (line: JournalDraftLine) => {
    if (line.amount !== 0n) out.push(line);
  };
  for (const l of parts.lines) {
    const own = parts.taxes.filter((t) => t.sourceLineNo === l.lineNo);
    const inclusive = own.filter((t) => t.inclusive).reduce((s, t) => s + t.amount, 0n);
    const merged = own.filter(nonRecoverable).reduce((s, t) => s + t.amount, 0n);
    push({
      account: { id: l.accountId },
      amount: -o * (l.amount - inclusive + merged),
      dimensions: dimsOf.get(l.lineNo) ?? header,
      ...(l.description ? { memo: l.description } : {}),
    });
  }
  for (const t of parts.taxes) {
    if (nonRecoverable(t)) continue;
    push({
      account: { id: t.accountId },
      amount: -o * t.amount,
      dimensions: (t.sourceLineNo !== null ? dimsOf.get(t.sourceLineNo) : undefined) ?? header,
      memo: t.code,
    });
  }
  for (const w of parts.withholding) {
    push({
      account: { id: w.accountId },
      amount: o * w.amount,
      dimensions: (w.sourceLineNo !== null ? dimsOf.get(w.sourceLineNo) : undefined) ?? header,
      memo: w.code,
    });
  }
  const party = (side: BalanceSide, documentId: string) => ({
    id: row.partyId,
    openItem: { side, documentId },
  });
  if (row.retentionAccountId) {
    push({
      account: { id: row.retentionAccountId },
      amount: o * totals.retention,
      party: party(spec.item, row.id),
      dimensions: header,
      memo: 'retention',
    });
  }
  if (parts.recoveries.length) {
    const payments = await ctx.tx
      .select({ id: payment.id, accountId: payment.remainderAccountId })
      .from(payment)
      .where(
        inArray(
          payment.id,
          parts.recoveries.map((r) => r.paymentId),
        ),
      );
    const accountOf = new Map(payments.map((p) => [p.id, p.accountId]));
    for (const r of parts.recoveries) {
      const accountId = accountOf.get(r.paymentId);
      if (!accountId) throw new NotFound({ entity: 'accounting.payment', id: r.paymentId });
      push({
        account: { id: accountId },
        amount: o * r.amount,
        party: party(opposite(spec.item), r.paymentId),
        dimensions: header,
        memo: 'advance recovery',
      });
    }
  }
  push({
    account: { id: row.controlAccountId },
    amount: o * totals.receivable,
    party: party(spec.item, row.id),
    dimensions: header,
  });
  const draft: JournalDraft = {
    postingDate: row.postingDate,
    ...(row.description ? { description: row.description } : {}),
    dimensions: header,
    source: { type: row.sourceType ?? `accounting.${row.kind}`, id: row.sourceId ?? row.id },
    lines: out,
  };
  const partyEffect = out.reduce((s, l) => s + (l.party ? l.amount : 0n), 0n);
  return { draft, totals, partyEffect };
}

async function validateTrade(ctx: ServiceContext, row: TradeRow): Promise<TradeDraft> {
  const built = await tradeDraft(ctx, row);
  const lines = await resolveDraft(ctx, built.draft);
  await assertDimensions(
    ctx,
    lines.map((l) => ({ accountId: l.account.id, dimensions: l.dimensions })),
  );
  return built;
}

interface TaxPlan {
  readonly hash: string;
  readonly build: () => Promise<void>;
}

async function taxPlan(
  ctx: ServiceContext,
  row: TradeRow,
  lines: readonly LineRow[],
  manual: readonly ManualTax[],
): Promise<TaxPlan> {
  const s = await requireSettings(ctx);
  const source =
    row.kind === 'retentionRelease' && row.originalDocumentId
      ? await findTrade(ctx, row.originalDocumentId)
      : undefined;
  const spec = TRADE_SPECS[source?.kind ?? row.kind];
  const party = await taxParty(ctx, row.partyId);
  const reqLines = lines.map((l) => ({
    lineId: String(l.lineNo),
    amount: l.amount,
    ...(l.quantity !== null ? { quantity: l.quantity } : {}),
    ...(l.taxCategory !== null ? { taxCategory: l.taxCategory } : {}),
    ...(l.externalLineRef ? { externalLineRef: l.externalLineRef } : {}),
    dimensions: { ...row.dimensions, ...l.dimensions },
  }));
  const common = {
    side: spec.side,
    kind: row.kind,
    postingDate: row.postingDate,
    currency: row.currency,
    precision: s.currencyPrecision,
    party,
  };
  const taxRequest = {
    ...common,
    documentDate: row.documentDate,
    pricesIncludeTax: row.pricesIncludeTax,
    lines: reqLines,
  };
  const taxId = s.taxProviderId;
  const whId = s.withholdingProviderId;
  const hash = createHash('sha256')
    .update(canonicalJson({ taxId, whId, taxRequest, manual }))
    .digest('hex');
  const build = async () => {
    await ctx.tx.delete(invoiceTaxLine).where(eq(invoiceTaxLine.documentId, row.id));
    await ctx.tx
      .delete(invoiceWithholdingLine)
      .where(eq(invoiceWithholdingLine.documentId, row.id));
    const dimsOf = new Map(reqLines.map((l) => [Number(l.lineId), l.dimensions]));
    const taxRows: (typeof invoiceTaxLine.$inferInsert)[] = [];
    let taxProviderResponse: unknown = null;
    let taxVersion: string | null = null;
    if (!taxId) {
      if (lines.some((l) => l.taxCategory !== null)) {
        throw new AccountingTaxProviderMissing({ kind: 'tax' });
      }
      for (const m of manual) {
        const acc = await resolveAccount(ctx, m.account, {
          dimensions: (m.lineNo ? dimsOf.get(m.lineNo) : undefined) ?? row.dimensions,
        });
        if (m.lineNo !== undefined && !dimsOf.has(m.lineNo)) {
          throw invalid('taxLines', `Line ${String(m.lineNo)} does not exist`);
        }
        taxRows.push({
          documentId: row.id,
          lineNo: taxRows.length + 1,
          organizationId: ctx.organizationId,
          sourceLineNo: m.lineNo ?? null,
          code: m.code,
          rate: m.rate ?? null,
          base: m.base ?? null,
          amount: m.amount,
          accountId: acc.id,
          recoverable: m.recoverable ?? true,
          inclusive: false,
          manual: true,
        });
      }
    } else {
      if (manual.length) throw invalid('taxLines', 'Manual tax lines need no tax provider');
      const result = await calculateTax(ctx, taxId, taxRequest);
      taxProviderResponse = result;
      taxVersion = result.providerVersion;
      for (const line of result.lines) {
        for (const t of line.taxes) {
          const acc = await resolveAccount(ctx, t.account, {
            dimensions: dimsOf.get(Number(line.lineId)) ?? row.dimensions,
          });
          taxRows.push({
            documentId: row.id,
            lineNo: taxRows.length + 1,
            organizationId: ctx.organizationId,
            sourceLineNo: Number(line.lineId),
            code: t.code,
            rate: t.rate,
            base: t.base,
            amount: t.amount,
            accountId: acc.id,
            recoverable: t.recoverable,
            inclusive: t.inclusive,
            manual: false,
          });
        }
      }
    }
    if (taxRows.length) await ctx.tx.insert(invoiceTaxLine).values(taxRows);
    let whRaw: unknown = null;
    let whVersion: string | null = null;
    if (whId) {
      const taxOf = (lineNo: number) =>
        taxRows
          .filter((t) => t.sourceLineNo === lineNo && !t.inclusive)
          .reduce((sum, t) => sum + t.amount, 0n);
      const result = await calculateWithholding(ctx, whId, {
        ...common,
        stage: 'document',
        documentDate: row.documentDate,
        lines: reqLines.map((l) => ({ ...l, tax: taxOf(Number(l.lineId)) })),
      });
      whRaw = result;
      whVersion = result.providerVersion;
      const whRows: (typeof invoiceWithholdingLine.$inferInsert)[] = [];
      for (const w of result.lines) {
        const acc = await resolveAccount(ctx, w.account, {
          dimensions: (w.lineId ? dimsOf.get(Number(w.lineId)) : undefined) ?? row.dimensions,
        });
        whRows.push({
          documentId: row.id,
          lineNo: whRows.length + 1,
          organizationId: ctx.organizationId,
          sourceLineNo: w.lineId ? Number(w.lineId) : null,
          code: w.code,
          rate: w.rate,
          base: w.base,
          amount: w.amount,
          accountId: acc.id,
        });
      }
      if (whRows.length) await ctx.tx.insert(invoiceWithholdingLine).values(whRows);
    }
    await ctx.tx
      .update(invoice)
      .set({
        taxProviderId: taxId,
        taxProviderVersion: taxVersion,
        taxProviderResponse:
          taxProviderResponse === null ? null : JSON.parse(canonicalJson(taxProviderResponse)),
        taxRequestHash: hash,
        withholdingProviderId: whId,
        withholdingProviderVersion: whVersion,
        withholdingProviderResponse: whRaw === null ? null : JSON.parse(canonicalJson(whRaw)),
      })
      .where(eq(invoice.id, row.id));
  };
  return { hash, build };
}

function manualOf(taxes: readonly TaxRow[]): ManualTax[] {
  return taxes
    .filter((t) => t.manual)
    .map((t) => ({
      code: t.code,
      account: { id: t.accountId },
      amount: t.amount,
      ...(t.rate !== null ? { rate: t.rate } : {}),
      ...(t.base !== null ? { base: t.base } : {}),
      ...(t.sourceLineNo !== null ? { lineNo: t.sourceLineNo } : {}),
      recoverable: t.recoverable,
    }));
}

function hashContent(kind: string, input: TradeInput): string {
  return createHash('sha256')
    .update(canonicalJson({ kind, ...input, customFields: input.customFields ?? {} }))
    .digest('hex');
}

async function saveTrade(
  ctx: ServiceContext,
  kind: TradeKind,
  id: string,
  input: TradeInput,
  existing: TradeRow | undefined,
): Promise<TradeRow> {
  const spec = TRADE_SPECS[kind];
  const s = await requireSettings(ctx);
  if (input.currency !== s.functionalCurrency) {
    throw new CurrencyNotSupported({ currency: input.currency, functional: s.functionalCurrency });
  }
  if (spec.note && (input.retention || input.advanceRecoveries?.length)) {
    throw invalid('retention', 'Credit and debit notes carry no retention or advance recovery');
  }
  const role = input.partyRole ?? spec.role;
  const p = await loadParty(ctx, input.partyId, role);
  const header = input.dimensions ?? {};
  const control = await partyAccountFor(
    ctx,
    input.controlAccount ?? { mapping: spec.control },
    input.partyId,
    role,
    header,
  );
  if (input.originalDocumentId) {
    const a = await findTrade(ctx, input.originalDocumentId);
    if (
      !a ||
      a.partyId !== input.partyId ||
      TRADE_SPECS[a.kind].side !== spec.side ||
      a.status !== 'posted'
    ) {
      throw invalid('originalDocumentId', 'Not a posted document of this party and side');
    }
  }
  const retentionAccount = input.retention
    ? await partyAccountFor(
        ctx,
        input.retention.account ?? { mapping: spec.retention },
        input.partyId,
        role,
        header,
      )
    : null;
  for (const r of input.advanceRecoveries ?? []) {
    const [pay] = await ctx.tx
      .select()
      .from(payment)
      .where(and(eq(payment.organizationId, ctx.organizationId), eq(payment.id, r.paymentId)));
    const expected = spec.side === 'sales' ? 'receipt' : 'payment';
    if (
      !pay ||
      pay.partyId !== input.partyId ||
      pay.kind !== expected ||
      pay.purpose !== 'advance' ||
      pay.status !== 'posted'
    ) {
      throw invalid('advanceRecoveries', 'Not a posted advance of this party');
    }
  }
  const lineRows: (typeof invoiceLine.$inferInsert)[] = [];
  for (const [i, line] of input.lines.entries()) {
    const acc = await resolveAccount(ctx, line.account, {
      dimensions: { ...header, ...line.dimensions },
    });
    lineRows.push({
      documentId: id,
      lineNo: i + 1,
      organizationId: ctx.organizationId,
      description: line.description ?? null,
      quantity: line.quantity ?? null,
      unitPrice: line.unitPrice ?? null,
      discount: line.discount ?? 0n,
      amount: lineAmount(line),
      accountId: acc.id,
      accountRef: line.account,
      taxCategory: line.taxCategory ?? null,
      dimensions: line.dimensions ?? {},
      externalLineRef: line.ref ?? null,
      customFields: ctx.extensionFields.parse('accounting.invoice_line', line.customFields ?? {})
        .customFields,
    });
  }
  const { customFields } = ctx.extensionFields.parse(
    'accounting.invoice',
    input.customFields ?? {},
  );
  const values = {
    partyId: input.partyId,
    partyRole: role,
    controlAccountId: control.id,
    documentDate: input.documentDate,
    postingDate: input.postingDate ?? input.documentDate,
    dueDate:
      input.dueDate ??
      (spec.note ? input.documentDate : addDays(input.documentDate, termsDays(p, role))),
    originalDocumentId: input.originalDocumentId ?? null,
    sourceType: input.source?.type ?? null,
    sourceId: input.source?.id ?? null,
    pricesIncludeTax: input.pricesIncludeTax ?? false,
    currency: input.currency,
    description: input.description ?? null,
    externalReference: input.externalReference ?? null,
    dimensions: header,
    retention: input.retention
      ? {
          ...(input.retention.percent !== undefined ? { percent: input.retention.percent } : {}),
          ...(input.retention.amount !== undefined
            ? { amount: input.retention.amount.toString() }
            : {}),
          base: input.retention.base ?? 'net',
        }
      : null,
    retentionAccountId: retentionAccount?.id ?? null,
    contentHash: hashContent(kind, input),
    customFields,
  };
  if (existing) {
    await ctx.tx.delete(invoiceLine).where(eq(invoiceLine.documentId, id));
    await ctx.tx.delete(advanceRecoveryLine).where(eq(advanceRecoveryLine.documentId, id));
    await ctx.tx
      .update(invoice)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(invoice.id, id));
  } else {
    await ctx.tx.insert(invoice).values({
      id,
      organizationId: ctx.organizationId,
      kind,
      createdBy: ctx.actor,
      ...values,
    });
  }
  await ctx.tx.insert(invoiceLine).values(lineRows);
  const recoveries = input.advanceRecoveries ?? [];
  if (recoveries.length) {
    await ctx.tx.insert(advanceRecoveryLine).values(
      recoveries.map((r, i) => ({
        documentId: id,
        lineNo: i + 1,
        organizationId: ctx.organizationId,
        paymentId: r.paymentId,
        amount: r.amount,
      })),
    );
  }
  let row = await findTrade(ctx, id);
  if (!row) throw new NotFound({ entity: `accounting.${kind}`, id });
  const parts = await loadParts(ctx, id);
  const manual = input.taxLines ?? (existing ? manualOf(parts.taxes) : []);
  await (await taxPlan(ctx, row, parts.lines, manual)).build();
  row = (await findTrade(ctx, id)) ?? row;
  await validateTrade(ctx, row);
  return row;
}

export async function toTradeOutput(ctx: ServiceContext, row: TradeRow): Promise<InvoiceOutput> {
  const parts = await loadParts(ctx, row.id);
  const totals = computeTotals(row, parts);
  const accounts = await accountsByIds(ctx, [...new Set(parts.lines.map((l) => l.accountId))]);
  return {
    documentType: `accounting.${row.kind}`,
    id: row.id,
    kind: row.kind,
    number: row.number,
    status: row.status,
    partyId: row.partyId,
    partyRole: row.partyRole,
    controlAccountId: row.controlAccountId,
    documentDate: row.documentDate,
    postingDate: row.postingDate,
    dueDate: row.dueDate,
    currency: row.currency,
    description: row.description,
    externalReference: row.externalReference,
    dimensions: row.dimensions,
    source: row.sourceType && row.sourceId ? { type: row.sourceType, id: row.sourceId } : null,
    originalDocumentId: row.originalDocumentId,
    pricesIncludeTax: row.pricesIncludeTax,
    taxProviderId: row.taxProviderId,
    taxProviderVersion: row.taxProviderVersion,
    withholdingProviderId: row.withholdingProviderId,
    withholdingProviderVersion: row.withholdingProviderVersion,
    retention:
      row.retention && row.retentionAccountId
        ? {
            percent: row.retention.percent ?? null,
            amount: totals.retention,
            base: row.retention.base,
            accountId: row.retentionAccountId,
          }
        : null,
    holdReason: row.holdReason,
    reversalDate: row.reversalDate,
    lines: parts.lines.map((l) => ({
      lineNo: l.lineNo,
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      discount: l.discount,
      amount: l.amount,
      accountId: l.accountId,
      accountCode: accounts.get(l.accountId)?.code ?? '',
      taxCategory: l.taxCategory,
      dimensions: l.dimensions,
      ref: l.externalLineRef ?? null,
      customFields: l.customFields,
    })),
    taxLines: parts.taxes.map((t) => ({
      lineNo: t.lineNo,
      sourceLineNo: t.sourceLineNo,
      code: t.code,
      rate: t.rate,
      base: t.base,
      amount: t.amount,
      accountId: t.accountId,
      recoverable: t.recoverable,
      inclusive: t.inclusive,
      manual: t.manual,
    })),
    withholdingLines: parts.withholding.map((w) => ({
      lineNo: w.lineNo,
      sourceLineNo: w.sourceLineNo,
      code: w.code,
      rate: w.rate,
      base: w.base,
      amount: w.amount,
      accountId: w.accountId,
    })),
    advanceRecoveries: parts.recoveries.map((r) => ({
      lineNo: r.lineNo,
      paymentId: r.paymentId,
      amount: r.amount,
    })),
    totals,
    customFields: row.customFields,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    submittedAt: row.submittedAt,
    postedAt: row.postedAt,
  };
}

async function partyBalance(
  ctx: ServiceContext,
  asset: string,
  partyId: string,
  role: string,
): Promise<bigint> {
  const accounts = await ctx.tx
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.organizationId, ctx.organizationId), eq(account.partyRole, role)));
  let total = 0n;
  for (const a of accounts) {
    const rows = await ctx.plugin(ledgerRef).balances({
      book: 'gl',
      accountPrefix: `acct:${a.id}:party:${partyId}`,
      asset,
    });
    total += rows.reduce((s, b) => s + b.posted, 0n);
  }
  return total;
}

async function checkCreditLimit(ctx: ServiceContext, row: TradeRow, effect: bigint): Promise<void> {
  const spec = TRADE_SPECS[row.kind];
  if (spec.side !== 'sales' || balanceSideOf(row) !== 'dr' || effect <= 0n) return;
  const s = await requireSettings(ctx);
  if (s.creditLimitPolicy === 'off') return;
  const key = JSON.stringify(['accounting.credit', ctx.organizationId, row.partyId]);
  await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const [p] = await ctx.plugin(partyRef).getMany({ partyIds: [row.partyId] });
  const terms = p?.roles.find((r) => r.role === row.partyRole)?.terms as
    { creditLimit?: unknown } | undefined;
  if (typeof terms?.creditLimit !== 'string') return;
  const limit = BigInt(terms.creditLimit);
  const exposure =
    (await partyBalance(ctx, functionalAsset(s), row.partyId, row.partyRole)) + effect;
  if (exposure <= limit) return;
  const overridden =
    s.creditLimitPolicy === 'block' && (await ctx.can('accounting.creditLimit.override'));
  if (s.creditLimitPolicy === 'block' && !overridden) {
    throw new AccountingCreditLimitExceeded({
      partyId: row.partyId,
      limit: limit.toString(),
      exposure: exposure.toString(),
    });
  }
  await ctx.audit({
    action: 'accounting.creditLimit.exceeded',
    entity: { type: `accounting.${row.kind}`, id: row.id },
    data: { limit: limit.toString(), exposure: exposure.toString(), overridden },
  });
  await ctx.emit(creditLimitExceeded, {
    partyId: row.partyId,
    documentType: `accounting.${row.kind}`,
    documentId: row.id,
    limit: limit.toString(),
    exposure: exposure.toString(),
    overridden,
  });
}

export async function lockTrade(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<TradeRow> {
  const kind = documentType.slice('accounting.'.length);
  const [row] = await ctx.tx
    .select()
    .from(invoice)
    .where(and(eq(invoice.organizationId, ctx.organizationId), eq(invoice.id, id)))
    .for('update');
  if (!row || row.kind !== kind) throw new NotFound({ entity: documentType, id });
  return row;
}

export async function tradeLifecycle(
  ctx: ServiceContext,
  documentType: string,
  id: string,
): Promise<Lifecycle<TradeRow>> {
  const row = await lockTrade(ctx, documentType, id);
  return {
    documentType,
    row,
    async patch(values) {
      const [u] = await ctx.tx
        .update(invoice)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(invoice.id, row.id))
        .returning();
      if (!u) throw new NotFound({ entity: documentType, id });
      return u;
    },
    async prepareSubmit(current) {
      if (current.status === 'draft') {
        const parts = await loadParts(ctx, current.id);
        const plan = await taxPlan(ctx, current, parts.lines, manualOf(parts.taxes));
        if (plan.hash !== current.taxRequestHash) await plan.build();
      }
      await validateTrade(ctx, (await findTrade(ctx, current.id)) ?? current);
    },
    async subject(current): Promise<SubmissionSubject> {
      const totals = await tradeTotals(ctx, current);
      return {
        documentType,
        documentId: current.id,
        number: current.number,
        amount: totals.gross,
        currency: current.currency,
        partyId: current.partyId,
        dimensions: current.dimensions,
        postingDate: current.postingDate,
        createdBy: current.createdBy,
      };
    },
    async beforePost(current) {
      const built = await tradeDraft(ctx, current);
      await checkCreditLimit(ctx, current, built.partyEffect);
    },
    async post(current) {
      const built = await tradeDraft(ctx, current);
      return postDraft(ctx, built.draft, {
        reference: postReference(current),
        kind: current.kind,
        documentType,
        documentId: current.id,
        number: current.number,
      });
    },
    output: (current) => toTradeOutput(ctx, current),
  };
}

export const UpdateTradeFields = TradeFields.partial();

export async function updateTradeDraft(
  ctx: ServiceContext,
  documentType: string,
  id: string,
  input: z.output<typeof UpdateTradeFields>,
): Promise<InvoiceOutput> {
  const row = await lockTrade(ctx, documentType, id);
  await requireWrite(ctx, TRADE_SPECS[row.kind].permission);
  if (row.status !== 'draft') {
    throw new AccountingInvalidState({ documentId: row.id, status: row.status, action: 'update' });
  }
  const parts = await loadParts(ctx, row.id);
  const current: TradeInput = {
    partyId: row.partyId,
    partyRole: row.partyRole,
    controlAccount: { id: row.controlAccountId },
    documentDate: row.documentDate,
    postingDate: row.postingDate,
    dueDate: row.dueDate,
    currency: row.currency,
    dimensions: row.dimensions,
    pricesIncludeTax: row.pricesIncludeTax,
    lines: parts.lines.map((l) => ({
      account: { id: l.accountId },
      amount: l.amount,
      discount: l.discount,
      ...(l.description !== null ? { description: l.description } : {}),
      ...(l.quantity !== null ? { quantity: l.quantity } : {}),
      ...(l.unitPrice !== null ? { unitPrice: l.unitPrice } : {}),
      ...(l.taxCategory !== null ? { taxCategory: l.taxCategory } : {}),
      dimensions: l.dimensions,
      ...(l.externalLineRef ? { externalLineRef: l.externalLineRef } : {}),
      customFields: l.customFields,
    })),
    taxLines: manualOf(parts.taxes),
    ...(row.description !== null ? { description: row.description } : {}),
    ...(row.externalReference !== null ? { externalReference: row.externalReference } : {}),
    ...(row.sourceType && row.sourceId
      ? { source: { type: row.sourceType, id: row.sourceId } }
      : {}),
    ...(row.originalDocumentId ? { originalDocumentId: row.originalDocumentId } : {}),
    ...(row.retention && row.retentionAccountId
      ? {
          retention: {
            ...(row.retention.percent !== undefined ? { percent: row.retention.percent } : {}),
            ...(row.retention.amount !== undefined ? { amount: BigInt(row.retention.amount) } : {}),
            base: row.retention.base,
            account: { id: row.retentionAccountId },
          },
        }
      : {}),
    ...(parts.recoveries.length
      ? {
          advanceRecoveries: parts.recoveries.map((r) => ({
            paymentId: r.paymentId,
            amount: r.amount,
          })),
        }
      : {}),
    customFields: row.customFields,
  };
  const merged: TradeInput = { ...current };
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
  }
  if (input.partyId && input.partyId !== row.partyId && !input.controlAccount) {
    delete (merged as { controlAccount?: unknown }).controlAccount;
  }
  if (input.documentDate && !input.dueDate) delete (merged as { dueDate?: unknown }).dueDate;
  if (input.documentDate && !input.postingDate) {
    delete (merged as { postingDate?: unknown }).postingDate;
  }
  const saved = await saveTrade(ctx, row.kind, row.id, merged, row);
  await ctx.audit({
    action: 'accounting.document.updated',
    entity: { type: documentType, id: row.id },
  });
  return toTradeOutput(ctx, saved);
}

async function createTrade(
  ctx: ServiceContext,
  kind: TradeKind,
  input: TradeInput & { id?: string | undefined },
): Promise<InvoiceOutput> {
  const { id: givenId, ...fields } = input;
  await requireWrite(ctx, TRADE_SPECS[kind].permission);
  if (givenId) {
    const existing = await findTrade(ctx, givenId);
    if (existing) {
      if (existing.kind === kind && existing.contentHash === hashContent(kind, fields)) {
        return toTradeOutput(ctx, existing);
      }
      throw new Conflict({ reason: 'document id exists with other content' });
    }
  }
  const id = givenId ?? uuidv7();
  const row = await saveTrade(ctx, kind, id, fields, undefined);
  await ctx.audit({
    action: 'accounting.document.created',
    entity: { type: `accounting.${kind}`, id },
  });
  return toTradeOutput(ctx, row);
}

const CreateTrade = TradeFields.extend({ id: z.uuid().optional() });
const CreateNote = CreateTrade.extend({ side: z.enum(['sales', 'purchase']) });

export const tradeServices = {
  createSalesInvoice: defineService({
    input: CreateTrade,
    output: InvoiceOutput,
    permission: 'accounting.salesInvoice.write',
    kind: 'mutation',
    handler: (input, ctx) => createTrade(ctx, 'salesInvoice', input),
  }),

  createPurchaseBill: defineService({
    input: CreateTrade,
    output: InvoiceOutput,
    permission: 'accounting.purchaseBill.write',
    kind: 'mutation',
    handler: (input, ctx) => createTrade(ctx, 'purchaseBill', input),
  }),

  createCreditNote: defineService({
    input: CreateNote,
    output: InvoiceOutput,
    permission: 'accounting.read',
    kind: 'mutation',
    handler: ({ side, ...input }, ctx) =>
      createTrade(ctx, side === 'sales' ? 'salesCreditNote' : 'purchaseCreditNote', input),
  }),

  createDebitNote: defineService({
    input: CreateNote,
    output: InvoiceOutput,
    permission: 'accounting.read',
    kind: 'mutation',
    handler: ({ side, ...input }, ctx) =>
      createTrade(ctx, side === 'sales' ? 'salesDebitNote' : 'purchaseDebitNote', input),
  }),
};

export async function tradeRows(
  ctx: ServiceContext,
  ids: readonly string[],
): Promise<Map<string, TradeRow>> {
  if (!ids.length) return new Map();
  const rows = await ctx.tx
    .select()
    .from(invoice)
    .where(and(eq(invoice.organizationId, ctx.organizationId), inArray(invoice.id, [...ids])));
  return new Map(rows.map((r) => [r.id, r]));
}
