// SPDX-License-Identifier: MIT
import { accountingRef } from '@counterbook/accounting';
import type { SubmissionCheck, SubmissionSubject } from '@counterbook/accounting';
import { defaultAccount, invoice } from '@counterbook/accounting/schema';
import { budgetRef } from '@counterbook/budget';
import { createHash } from 'node:crypto';
import { Conflict, NotFound, canonicalJson } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { itemRef } from '@counterbook/item';
import { clockPoint } from '@counterbook/ledger';
import { partyRef } from '@counterbook/party';
import { and, asc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import {
  CONSUMPTION_MAPPING,
  ProcurementInvalid,
  ProcurementInvalidTransition,
  ProcurementSupplierBlocked,
  ProcurementSupplierRequired,
  ProcurementVersionConflict,
  lineChecksPoint,
  submissionChecksPoint,
} from './model.js';
import type { LineView } from './model.js';
import {
  billMatch,
  billMatchLine,
  quotationComparison,
  quotationComparisonLine,
  goodsReceipt,
  goodsReceiptLine,
  purchaseOrder,
  purchaseOrderLine,
  supplierQuotation,
  supplierQuotationLine,
  purchaseRequisition,
  purchaseRequisitionLine,
  requestForQuotation,
  requestForQuotationLine,
  settings,
  supplierReturn,
  supplierReturnLine,
} from './schema.js';
import type { IssuedVariance, BillBeforeReceipt } from './schema.js';

export interface Tolerances {
  readonly receiptTolerancePct: number;
  readonly priceTolerancePct: number;
  readonly priceToleranceAmount: bigint;
  readonly issuedVariance: IssuedVariance;
  readonly billBeforeReceipt: BillBeforeReceipt;
}

export function hashOf(input: unknown): string {
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

export function minorTimes(quantity: string, unitPrice: bigint): bigint {
  const v = new Decimal(quantity).mul(new Decimal(unitPrice.toString()));
  return BigInt(v.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN).toFixed(0));
}

export function majorOf(minor: bigint, precision: number): string {
  const sign = minor < 0n ? '-' : '';
  const abs = minor < 0n ? -minor : minor;
  if (precision <= 0) return sign + abs.toString();
  const scale = 10n ** BigInt(precision);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(precision, '0');
  return `${sign}${whole.toString()}.${frac}`;
}

export function qtyGt(a: string, b: string): boolean {
  return new Decimal(a).gt(b);
}

export function qtyAdd(a: string, b: string): string {
  return new Decimal(a).add(b).toString();
}

export function receiptCap(ordered: string, pct: number): string {
  return new Decimal(ordered)
    .mul(100 + pct)
    .div(100)
    .toString();
}

/** True when the billed unit price sits outside the order price ± tolerance. */
export function priceOutside(
  order: bigint,
  billed: bigint,
  pct: number,
  absolute: bigint,
): boolean {
  const diff = billed > order ? billed - order : order - billed;
  const pctBand = (order * BigInt(pct)) / 100n;
  const band = pctBand > absolute ? pctBand : absolute;
  return diff > band;
}

export function splitDelta(
  delta: bigint,
  billedQty: string,
  onHandQty: string,
): { onHand: bigint; issued: bigint } {
  if (delta === 0n) return { onHand: 0n, issued: 0n };
  const billed = new Decimal(billedQty);
  if (billed.isZero()) return { onHand: 0n, issued: delta };
  const held = Decimal.min(billed, Decimal.max(new Decimal(onHandQty), new Decimal(0)));
  const onHand = BigInt(
    new Decimal(delta.toString())
      .mul(held.div(billed))
      .toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN)
      .toFixed(0),
  );
  return { onHand, issued: delta - onHand };
}

export async function todayOf(ctx: ServiceContext): Promise<string> {
  const clock = ctx.extensions(clockPoint).at(-1);
  if (clock) return clock.today(ctx);
  return new Date().toISOString().slice(0, 10);
}

export async function functionalOf(
  ctx: ServiceContext,
): Promise<{ code: string; precision: number }> {
  const s = await ctx.plugin(accountingRef).getSettings({});
  return { code: s.functionalCurrency, precision: s.currencyPrecision };
}

export async function nextNumber(
  ctx: ServiceContext,
  series: string,
  date: string,
): Promise<string> {
  const years = await ctx.plugin(accountingRef).listFiscalYears({});
  const fy = years.find((y) => y.startDate <= date && date <= y.endDate);
  return ctx.numbering.next(series, { date, tokens: { FY: fy?.code ?? date.slice(0, 4) } });
}

export async function tolerancesOf(ctx: ServiceContext): Promise<Tolerances> {
  const [row] = await ctx.tx
    .select()
    .from(settings)
    .where(eq(settings.organizationId, ctx.organizationId));
  if (!row) {
    return {
      receiptTolerancePct: 0,
      priceTolerancePct: 0,
      priceToleranceAmount: 0n,
      issuedVariance: 'priceVariance',
      billBeforeReceipt: 'never',
    };
  }
  return {
    receiptTolerancePct: row.receiptTolerancePct,
    priceTolerancePct: row.priceTolerancePct,
    priceToleranceAmount: row.priceToleranceAmount,
    issuedVariance: row.issuedVariance,
    billBeforeReceipt: row.billBeforeReceipt,
  };
}

export async function lockOrder(ctx: ServiceContext, orderId: string): Promise<void> {
  await ctx.tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
      'procurement.order',
      ctx.organizationId,
      orderId,
    ])}, 0))`,
  );
}

export function sameHash(existing: { contentHash: string } | undefined, hash: string): boolean {
  if (!existing) return false;
  if (existing.contentHash !== hash) throw new Conflict({ reason: 'id exists with other content' });
  return true;
}

/** `row_version + 1` for the `set` of a state change on a draft-editable header. */
export function bump(table: { rowVersion: PgColumn }): SQL {
  return sql`${table.rowVersion} + 1`;
}

/** Refuses an edit made against a header that changed after the caller read it. */
export function requireVersion(row: { id: string; rowVersion: number }, expected: number): void {
  if (row.rowVersion !== expected) throw new ProcurementVersionConflict({ documentId: row.id });
}

export function transition(
  documentId: string,
  from: string,
  to: string,
  allowed: readonly string[],
) {
  if (!allowed.includes(from)) {
    throw new ProcurementInvalidTransition({ documentId, from, to });
  }
}

export async function requireSupplier(ctx: ServiceContext, partyId: string): Promise<void> {
  const party = await ctx.plugin(partyRef).get({ partyId });
  if (party.status === 'blocked') throw new ProcurementSupplierBlocked({ partyId });
  if (!party.roles.some((r) => r.role === 'supplier' && r.active)) {
    throw new ProcurementSupplierRequired({ partyId });
  }
}

export async function isStock(ctx: ServiceContext, itemId: string): Promise<boolean> {
  const row = await ctx.plugin(itemRef).getItem({ itemId });
  return row.tracked;
}

/** The account a stock line is budgeted against: the inventory consumption mapping. */
export async function consumptionAccountId(ctx: ServiceContext): Promise<string> {
  const rows = await ctx.tx
    .select({ accountId: defaultAccount.accountId, dimensions: defaultAccount.dimensions })
    .from(defaultAccount)
    .where(
      and(
        eq(defaultAccount.organizationId, ctx.organizationId),
        eq(defaultAccount.purpose, CONSUMPTION_MAPPING),
      ),
    );
  const plain = rows.find((r) => Object.keys(r.dimensions).length === 0);
  if (!plain) throw new ProcurementInvalid({ reason: 'consumption_account' });
  return plain.accountId;
}

export async function budgetAccountId(
  ctx: ServiceContext,
  line: { itemId: string | null; accountId: string | null },
): Promise<string> {
  if (line.itemId && (await isStock(ctx, line.itemId))) return consumptionAccountId(ctx);
  if (!line.accountId) throw new ProcurementInvalid({ reason: 'account' });
  return line.accountId;
}

export async function runLineChecks(
  ctx: ServiceContext,
  lines: readonly LineView[],
): Promise<void> {
  for (const line of lines) {
    for (const check of ctx.extensions(lineChecksPoint)) await check.check(ctx, line);
  }
}

export async function runChecks(
  ctx: ServiceContext,
  subject: SubmissionSubject,
): Promise<{ decision: 'proceed' } | { decision: 'hold'; reason?: string }> {
  let held: { decision: 'hold'; reason?: string } | undefined;
  for (const check of ctx.extensions(submissionChecksPoint)) {
    if (check.documentTypes && !check.documentTypes.includes(subject.documentType)) continue;
    const result = await check.check(ctx, subject);
    if (result.decision === 'hold' && !held) held = result;
  }
  return held ?? { decision: 'proceed' };
}

/**
 * The dimension entries that every line has with the same value. A key that one line lacks, or
 * that two lines give different values, is left out, so a rule scoped to one value never
 * applies to a document that spans several.
 */
export function sharedDimensions(
  lines: readonly { readonly dimensions: Readonly<Record<string, string>> }[],
): Record<string, string> {
  const [head, ...rest] = lines;
  if (!head) return {};
  const shared: Record<string, string> = {};
  for (const [key, value] of Object.entries(head.dimensions)) {
    if (rest.every((line) => line.dimensions[key] === value)) shared[key] = value;
  }
  return shared;
}

export function subjectOf(
  documentType: string,
  id: string,
  number: string | null,
  amount: bigint,
  currency: string,
  date: string,
  actor: unknown,
  shared: { dimensions?: Readonly<Record<string, string>>; partyId?: string } = {},
): SubmissionSubject {
  return {
    documentType,
    documentId: id,
    number,
    amount,
    currency,
    ...(shared.partyId ? { partyId: shared.partyId } : {}),
    dimensions: shared.dimensions ?? {},
    postingDate: date,
    createdBy: actor,
  };
}

export async function checkSpend(
  ctx: ServiceContext,
  input: {
    date: string;
    stage: 'requisition' | 'order' | 'actual';
    accountId: string;
    amount: bigint;
    dimensions: Record<string, string>;
  },
): Promise<void> {
  if (input.amount <= 0n) return;
  await ctx.plugin(budgetRef).check({
    date: input.date,
    stage: input.stage,
    accountId: input.accountId,
    amount: input.amount,
    dimensions: input.dimensions,
  });
}

export async function loadRequisition(ctx: ServiceContext, id: string, lock = true) {
  const q = ctx.tx
    .select()
    .from(purchaseRequisition)
    .where(
      and(
        eq(purchaseRequisition.id, id),
        eq(purchaseRequisition.organizationId, ctx.organizationId),
      ),
    );
  // Queries run read-only and must not lock.
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new NotFound({ entity: 'procurement.requisition', id });
  return row;
}

export async function requisitionLines(ctx: ServiceContext, requisitionId: string) {
  return ctx.tx
    .select()
    .from(purchaseRequisitionLine)
    .where(eq(purchaseRequisitionLine.purchaseRequisitionId, requisitionId))
    .orderBy(asc(purchaseRequisitionLine.lineNo));
}

export async function loadRfq(ctx: ServiceContext, id: string, lock = true) {
  const q = ctx.tx
    .select()
    .from(requestForQuotation)
    .where(
      and(
        eq(requestForQuotation.id, id),
        eq(requestForQuotation.organizationId, ctx.organizationId),
      ),
    );
  // Queries run read-only and must not lock.
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new NotFound({ entity: 'procurement.rfq', id });
  return row;
}

export async function rfqLines(ctx: ServiceContext, rfqId: string) {
  return ctx.tx
    .select()
    .from(requestForQuotationLine)
    .where(eq(requestForQuotationLine.requestForQuotationId, rfqId))
    .orderBy(asc(requestForQuotationLine.lineNo));
}

export async function loadQuotation(ctx: ServiceContext, id: string, lock = true) {
  const q = ctx.tx
    .select()
    .from(supplierQuotation)
    .where(
      and(eq(supplierQuotation.id, id), eq(supplierQuotation.organizationId, ctx.organizationId)),
    );
  // Queries run read-only and must not lock.
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new NotFound({ entity: 'procurement.quotation', id });
  return row;
}

export async function quotationLines(ctx: ServiceContext, quotationId: string) {
  return ctx.tx
    .select()
    .from(supplierQuotationLine)
    .where(eq(supplierQuotationLine.supplierQuotationId, quotationId));
}

export async function loadComparison(ctx: ServiceContext, id: string, lock = true) {
  const q = ctx.tx
    .select()
    .from(quotationComparison)
    .where(
      and(
        eq(quotationComparison.id, id),
        eq(quotationComparison.organizationId, ctx.organizationId),
      ),
    );
  // Queries run read-only and must not lock.
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new NotFound({ entity: 'procurement.comparison', id });
  return row;
}

export async function comparisonLines(ctx: ServiceContext, comparisonId: string) {
  return ctx.tx
    .select()
    .from(quotationComparisonLine)
    .where(eq(quotationComparisonLine.quotationComparisonId, comparisonId));
}

export async function loadOrder(ctx: ServiceContext, id: string, lock = true) {
  const q = ctx.tx
    .select()
    .from(purchaseOrder)
    .where(and(eq(purchaseOrder.id, id), eq(purchaseOrder.organizationId, ctx.organizationId)));
  // Queries run read-only and must not lock.
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new NotFound({ entity: 'procurement.order', id });
  return row;
}

export async function orderLines(ctx: ServiceContext, orderId: string) {
  return ctx.tx
    .select()
    .from(purchaseOrderLine)
    .where(eq(purchaseOrderLine.orderId, orderId))
    .orderBy(asc(purchaseOrderLine.lineNo));
}

export async function loadReceipt(ctx: ServiceContext, id: string, lock = true) {
  const q = ctx.tx
    .select()
    .from(goodsReceipt)
    .where(and(eq(goodsReceipt.id, id), eq(goodsReceipt.organizationId, ctx.organizationId)));
  // Queries run read-only and must not lock.
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new NotFound({ entity: 'procurement.receipt', id });
  return row;
}

export async function receiptLines(ctx: ServiceContext, receiptId: string) {
  return ctx.tx
    .select()
    .from(goodsReceiptLine)
    .where(eq(goodsReceiptLine.receiptId, receiptId))
    .orderBy(asc(goodsReceiptLine.lineNo));
}

export async function acceptedOf(ctx: ServiceContext, orderLineId: string): Promise<string> {
  const rows = await ctx.tx
    .select({ qty: goodsReceiptLine.quantityAccepted, status: goodsReceipt.status })
    .from(goodsReceiptLine)
    .innerJoin(goodsReceipt, eq(goodsReceipt.id, goodsReceiptLine.receiptId))
    .where(
      and(
        eq(goodsReceiptLine.orderLineId, orderLineId),
        eq(goodsReceipt.organizationId, ctx.organizationId),
      ),
    );
  return rows.filter((r) => r.status === 'posted').reduce((sum, r) => qtyAdd(sum, r.qty), '0');
}

export async function returnedOf(ctx: ServiceContext, receiptLineId: string): Promise<string> {
  const rows = await ctx.tx
    .select({ qty: supplierReturnLine.quantity, status: supplierReturn.status })
    .from(supplierReturnLine)
    .innerJoin(supplierReturn, eq(supplierReturn.id, supplierReturnLine.returnId))
    .where(eq(supplierReturnLine.receiptLineId, receiptLineId));
  return rows.filter((r) => r.status === 'posted').reduce((sum, r) => qtyAdd(sum, r.qty), '0');
}

export type { SubmissionCheck };

/** True when a live bill, not cancelled or reversed, matches one of these lines with no receipt. */
export async function hasDirectBill(
  ctx: ServiceContext,
  orderLineIds: readonly string[],
): Promise<boolean> {
  if (!orderLineIds.length) return false;
  const rows = await ctx.tx
    .select({ id: billMatchLine.id })
    .from(billMatchLine)
    .innerJoin(billMatch, eq(billMatch.id, billMatchLine.billMatchId))
    .innerJoin(invoice, eq(invoice.id, billMatch.billId))
    .where(
      and(
        eq(billMatchLine.organizationId, ctx.organizationId),
        inArray(billMatchLine.orderLineId, [...orderLineIds]),
        isNull(billMatchLine.receiptLineId),
        notInArray(invoice.status, ['cancelled', 'reversed']),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * The quantity of an order line that arrived and that no posted bill has taken. A return
 * comes off the billed quantity first (it raises a debit note), so billed and returned
 * overlap and only the larger of the two is gone.
 */
async function unbilledOf(ctx: ServiceContext, orderLineId: string): Promise<string> {
  const received = await ctx.tx
    .select({ id: goodsReceiptLine.id, qty: goodsReceiptLine.quantityAccepted })
    .from(goodsReceiptLine)
    .innerJoin(goodsReceipt, eq(goodsReceipt.id, goodsReceiptLine.receiptId))
    .where(
      and(
        eq(goodsReceiptLine.organizationId, ctx.organizationId),
        eq(goodsReceiptLine.orderLineId, orderLineId),
        eq(goodsReceipt.status, 'posted'),
      ),
    );
  const bills = await ctx.tx
    .select({ receiptLineId: billMatchLine.receiptLineId, qty: billMatchLine.quantity })
    .from(billMatchLine)
    .innerJoin(billMatch, eq(billMatch.id, billMatchLine.billMatchId))
    .innerJoin(invoice, eq(invoice.id, billMatch.billId))
    .where(
      and(
        eq(billMatchLine.organizationId, ctx.organizationId),
        eq(billMatchLine.orderLineId, orderLineId),
        eq(invoice.status, 'posted'),
      ),
    );
  let open = new Decimal(0);
  for (const line of received) {
    const billed = bills
      .filter((b) => b.receiptLineId === line.id)
      .reduce((sum, b) => sum.add(b.qty), new Decimal(0));
    const gone = Decimal.max(billed, await returnedOf(ctx, line.id));
    open = open.add(Decimal.max(0, new Decimal(line.qty).sub(gone)));
  }
  for (const bill of bills) if (!bill.receiptLineId) open = open.sub(bill.qty);
  return Decimal.max(0, open).toString();
}

/**
 * A closed order keeps budget only for what arrived and is not billed. Run it at the close,
 * and again when a bill, a return or a reversed receipt changes that quantity.
 */
export async function keepReceivedHolds(
  ctx: ServiceContext,
  order: { id: string; revision: number },
): Promise<void> {
  for (const line of await orderLines(ctx, order.id)) {
    await ctx.plugin(budgetRef).releaseCommitment({
      sourceId: line.id,
      revision: order.revision,
      keep: minorTimes(await unbilledOf(ctx, line.id), line.unitPrice),
    });
  }
}

/** The content of an update input: what a create would hash, without the version it read. */
export function contentOf<T extends { rowVersion: number }>(input: T): Omit<T, 'rowVersion'> {
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'rowVersion')) as Omit<
    T,
    'rowVersion'
  >;
}
