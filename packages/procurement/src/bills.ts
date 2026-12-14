// SPDX-License-Identifier: MIT
import { accountingRef, documentPosted, documentReversed } from '@counterbook/accounting';
import type { SubmissionCheck } from '@counterbook/accounting';
import {
  invoice,
  invoiceLine,
  invoiceTaxLine,
  paymentAllocation,
} from '@counterbook/accounting/schema';
import { budgetRef } from '@counterbook/budget';
import { Conflict, defineListener, defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { inventoryRef } from '@counterbook/inventory';
import { itemRef } from '@counterbook/item';
import { and, asc, eq, exists, inArray, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CONSUMPTION_MAPPING,
  Dimensions,
  GRNI_MAPPING,
  Id,
  IsoDate,
  Money,
  ProcurementInvalid,
  ProcurementOrderClosed,
  ProcurementOverbilled,
  Qty,
  VARIANCE_MAPPING,
  billMatched,
  returnPosted,
} from './model.js';
import {
  PageInput,
  dimensionsHold,
  groupBy,
  newestFirst,
  olderThan,
  pageOutput,
  requireCursor,
  takePage,
} from './lists.js';
import { postReceiptById } from './receipts.js';
import {
  RETURN_STATUSES,
  processedBill,
  billMatch,
  billMatchLine,
  goodsReceipt,
  goodsReceiptLine,
  purchaseOrder,
  purchaseOrderLine,
  supplierReturn,
  supplierReturnLine,
} from './schema.js';
import {
  budgetAccountId,
  functionalOf,
  hashOf,
  isStock,
  keepReceivedHolds,
  loadOrder,
  loadReceipt,
  lockOrder,
  majorOf,
  minorTimes,
  nextNumber,
  priceOutside,
  qtyAdd,
  qtyGt,
  receiptCap,
  receiptLines,
  returnedOf,
  sameHash,
  splitDelta,
  tolerancesOf,
} from './support.js';

const BillOut = z.object({
  matchId: z.string(),
  billId: z.string(),
  status: z.string(),
});

const AccountRef = z.union([
  z.object({ id: Id }),
  z.object({ code: z.string().min(1).max(32) }),
  z.object({ mapping: z.string().min(1).max(128) }),
]);

function dimsOf(input: Record<string, string> | null | undefined): Record<string, string> {
  return input ?? {};
}

async function matchByBill(ctx: ServiceContext, billId: string) {
  const [row] = await ctx.tx
    .select()
    .from(billMatch)
    .where(and(eq(billMatch.organizationId, ctx.organizationId), eq(billMatch.billId, billId)));
  return row;
}

async function matchLinesOf(ctx: ServiceContext, matchId: string) {
  return ctx.tx.select().from(billMatchLine).where(eq(billMatchLine.billMatchId, matchId));
}

async function findMatch(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(billMatch)
    .where(and(eq(billMatch.id, id), eq(billMatch.organizationId, ctx.organizationId)));
  return row;
}

async function billedIncludingDrafts(ctx: ServiceContext, receiptLineId: string): Promise<string> {
  const rows = await ctx.tx
    .select({ qty: billMatchLine.quantity, status: invoice.status })
    .from(billMatchLine)
    .innerJoin(billMatch, eq(billMatch.id, billMatchLine.billMatchId))
    .innerJoin(invoice, eq(invoice.id, billMatch.billId))
    .where(
      and(
        eq(billMatchLine.receiptLineId, receiptLineId),
        eq(billMatchLine.organizationId, ctx.organizationId),
      ),
    );
  return rows
    .filter((r) => r.status === 'draft' || r.status === 'submitted' || r.status === 'posted')
    .reduce((sum, r) => qtyAdd(sum, r.qty), '0');
}

interface BilledSlice {
  billId: string;
  unitPrice: bigint;
  billed: Decimal;
  /** What no debit note has given back yet. */
  open: Decimal;
}

/** The posted bills of a receipt line, less what its debit notes already gave back. */
async function billedSlices(ctx: ServiceContext, receiptLineId: string): Promise<BilledSlice[]> {
  const bills = await ctx.tx
    .select({
      qty: billMatchLine.quantity,
      unitPrice: billMatchLine.unitPrice,
      billId: billMatch.billId,
    })
    .from(billMatchLine)
    .innerJoin(billMatch, eq(billMatch.id, billMatchLine.billMatchId))
    .innerJoin(invoice, eq(invoice.id, billMatch.billId))
    .where(
      and(
        eq(billMatchLine.receiptLineId, receiptLineId),
        eq(billMatchLine.organizationId, ctx.organizationId),
        eq(invoice.status, 'posted'),
      ),
    )
    .orderBy(asc(billMatchLine.id));
  const slices = bills.map((b) => ({
    billId: b.billId,
    unitPrice: b.unitPrice,
    billed: new Decimal(b.qty),
    open: new Decimal(b.qty),
  }));
  const notes = await ctx.tx
    .select({
      qty: invoiceLine.quantity,
      unitPrice: invoiceLine.unitPrice,
      ref: invoiceLine.externalLineRef,
    })
    .from(invoiceLine)
    .innerJoin(invoice, eq(invoice.id, invoiceLine.documentId))
    .where(
      and(
        eq(invoiceLine.organizationId, ctx.organizationId),
        notInArray(invoice.status, ['cancelled', 'reversed']),
        inArray(
          invoiceLine.documentId,
          ctx.tx
            .select({ id: supplierReturn.debitNoteId })
            .from(supplierReturn)
            .innerJoin(supplierReturnLine, eq(supplierReturnLine.returnId, supplierReturn.id))
            .where(eq(supplierReturnLine.receiptLineId, receiptLineId)),
        ),
      ),
    );
  for (const note of notes) {
    if (note.ref?.id !== receiptLineId) continue;
    let left = new Decimal(note.qty ?? 0);
    const price = BigInt(note.unitPrice ?? 0);
    // Bills at the note's price first, so what stays open keeps the price it was billed at.
    const samePrice = slices.filter((s) => s.unitPrice === price);
    for (const slice of [...samePrice, ...slices.filter((s) => s.unitPrice !== price)]) {
      const taken = Decimal.min(left, slice.open);
      slice.open = slice.open.sub(taken);
      left = left.sub(taken);
    }
  }
  return slices;
}

export async function priceDecision(
  ctx: ServiceContext,
  billId: string,
): Promise<{ decision: 'proceed' } | { decision: 'hold'; reason: string }> {
  const match = await matchByBill(ctx, billId);
  if (!match) return { decision: 'proceed' };
  const tol = await tolerancesOf(ctx);
  for (const line of await matchLinesOf(ctx, match.id)) {
    if (
      priceOutside(
        line.orderUnitPrice,
        line.unitPrice,
        tol.priceTolerancePct,
        tol.priceToleranceAmount,
      )
    ) {
      return { decision: 'hold', reason: 'price_variance' };
    }
  }
  return { decision: 'proceed' };
}

export const priceVarianceCheck: SubmissionCheck = {
  id: 'procurement.price',
  documentTypes: ['accounting.purchaseBill'],
  check: (ctx, subject) => priceDecision(ctx, subject.documentId),
};

export async function guardSubmit(input: unknown, ctx: ServiceContext): Promise<undefined> {
  const parsed = z.object({ documentType: z.string(), id: z.uuid() }).safeParse(input);
  if (!parsed.success || parsed.data.documentType !== 'accounting.purchaseBill') return;
  const match = await matchByBill(ctx, parsed.data.id);
  if (!match) return;
  const tol = await tolerancesOf(ctx);
  const orderIds = new Set<string>();
  for (const line of await matchLinesOf(ctx, match.id)) {
    if (!line.receiptLineId) continue;
    const [receiptLine] = await ctx.tx
      .select()
      .from(goodsReceiptLine)
      .where(eq(goodsReceiptLine.id, line.receiptLineId));
    const [receipt] = receiptLine
      ? await ctx.tx.select().from(goodsReceipt).where(eq(goodsReceipt.id, receiptLine.receiptId))
      : [];
    if (receipt?.orderId) orderIds.add(receipt.orderId);
  }
  for (const orderId of [...orderIds].sort()) await lockOrder(ctx, orderId);
  for (const line of await matchLinesOf(ctx, match.id)) {
    if (line.receiptLineId) {
      const [receiptLine] = await ctx.tx
        .select()
        .from(goodsReceiptLine)
        .where(eq(goodsReceiptLine.id, line.receiptLineId));
      if (!receiptLine) continue;
      const cap = receiptCap(receiptLine.quantityAccepted, tol.receiptTolerancePct);
      const billed = await billedIncludingDrafts(ctx, line.receiptLineId);
      if (qtyGt(billed, cap)) {
        throw new ProcurementOverbilled({ lineId: line.receiptLineId, quantity: billed });
      }
    } else if (line.orderLineId) {
      const [orderLine] = await ctx.tx
        .select()
        .from(purchaseOrderLine)
        .where(eq(purchaseOrderLine.id, line.orderLineId));
      if (!orderLine) continue;
      const cap = receiptCap(orderLine.quantity, tol.receiptTolerancePct);
      if (qtyGt(line.quantity, cap)) {
        throw new ProcurementOverbilled({ lineId: line.orderLineId, quantity: line.quantity });
      }
    }
  }
  return undefined;
}

function withDims<T extends { amount: bigint }>(
  line: T,
  dimensions: Record<string, string>,
): T & { dimensions?: Record<string, string> } {
  return Object.keys(dimensions).length ? { ...line, dimensions } : line;
}

async function applyBill(ctx: ServiceContext, billId: string): Promise<void> {
  const inserted = await ctx.tx
    .insert(processedBill)
    .values({ organizationId: ctx.organizationId, billId })
    .onConflictDoNothing()
    .returning({ billId: processedBill.billId });
  if (!inserted.length) return;
  const match = await matchByBill(ctx, billId);
  if (!match) return;
  const lines = await matchLinesOf(ctx, match.id);
  const tol = await tolerancesOf(ctx);
  const currency = await functionalOf(ctx);
  interface Group {
    itemId: string;
    locationId: string;
    delta: bigint;
    billedQty: string;
    dimensions: Record<string, string>;
  }
  const groups = new Map<string, Group>();
  let total = 0n;
  const closed = new Map<string, typeof purchaseOrder.$inferSelect>();
  for (const line of lines) {
    total += line.amount;
    const receiptLine = line.receiptLineId
      ? (
          await ctx.tx
            .select()
            .from(goodsReceiptLine)
            .where(eq(goodsReceiptLine.id, line.receiptLineId))
        )[0]
      : undefined;
    const orderLine = line.orderLineId
      ? (
          await ctx.tx
            .select()
            .from(purchaseOrderLine)
            .where(eq(purchaseOrderLine.id, line.orderLineId))
        )[0]
      : undefined;
    const dimensions = dimsOf(orderLine?.dimensions ?? receiptLine?.dimensions);
    const itemId = receiptLine?.itemId ?? orderLine?.itemId ?? null;
    const accountId = receiptLine?.accountId ?? orderLine?.accountId ?? null;
    const stocked = itemId ? await isStock(ctx, itemId) : false;
    if (receiptLine && stocked && itemId) {
      const [receipt] = await ctx.tx
        .select()
        .from(goodsReceipt)
        .where(eq(goodsReceipt.id, receiptLine.receiptId));
      if (receipt?.locationId) {
        const delta = line.amount - minorTimes(line.quantity, line.orderUnitPrice);
        const key = `${receipt.locationId}:${itemId}`;
        const group = groups.get(key) ?? {
          itemId,
          locationId: receipt.locationId,
          delta: 0n,
          billedQty: '0',
          dimensions,
        };
        group.delta += delta;
        group.billedQty = qtyAdd(group.billedQty, line.quantity);
        groups.set(key, group);
      }
    } else if (receiptLine && !stocked) {
      const delta = line.amount - minorTimes(line.quantity, line.orderUnitPrice);
      if (delta !== 0n) {
        await ctx.plugin(accountingRef).postJournal({
          reference: `procurement:variance:${line.id}`,
          postingDate: match.documentDate,
          source: { type: 'procurement.variance', id: line.id },
          lines: [
            withDims({ account: { mapping: VARIANCE_MAPPING }, amount: delta }, dimensions),
            withDims({ account: { mapping: GRNI_MAPPING }, amount: -delta }, dimensions),
          ],
        });
      }
    }
    const budgetAccount = await budgetAccountId(ctx, { itemId, accountId });
    const order = orderLine
      ? (
          await ctx.tx.select().from(purchaseOrder).where(eq(purchaseOrder.id, orderLine.orderId))
        )[0]
      : undefined;
    if (order?.status === 'closed') closed.set(order.id, order);
    const orderAmount = minorTimes(line.quantity, line.orderUnitPrice);
    await ctx.plugin(budgetRef).consume({
      date: match.documentDate,
      source: { type: 'procurement.billMatch', id: line.id },
      accountId: budgetAccount,
      amount: line.amount,
      dimensions,
      ...(order && line.orderLineId
        ? {
            commitment: {
              sourceId: line.orderLineId,
              revision: order.revision,
              orderAmount,
            },
          }
        : {}),
    });
    let unitId = receiptLine?.unitId ?? orderLine?.unitId ?? null;
    if (itemId && !unitId) {
      const item = await ctx.plugin(itemRef).getItem({ itemId });
      unitId = item.stockUnitId ?? item.purchaseUnitId;
    }
    if (itemId && unitId) {
      await ctx.plugin(itemRef).recordPrice({
        itemId,
        supplierPartyId: match.partyId,
        unitId,
        currency: currency.code,
        amount: majorOf(line.unitPrice, currency.precision),
        effectiveDate: match.documentDate,
      });
    }
  }
  for (const group of groups.values()) {
    const onHand = await ctx.plugin(inventoryRef).onHand({
      locationId: group.locationId,
      itemId: group.itemId,
    });
    const row = onHand[0];
    const split = splitDelta(group.delta, group.billedQty, row?.quantity ?? '0');
    if (split.onHand !== 0n && row && qtyGt(row.quantity, '0')) {
      const next = row.value + split.onHand;
      if (next < 0n) throw new ProcurementInvalid({ reason: 'revalue' });
      await ctx.plugin(inventoryRef).revalue({
        locationId: group.locationId,
        postingDate: match.documentDate,
        offsetAccount: { mapping: GRNI_MAPPING },
        ...(Object.keys(group.dimensions).length ? { dimensions: group.dimensions } : {}),
        lines: [{ itemId: group.itemId, value: next }],
      });
    }
    const issued =
      split.onHand !== 0n && row && qtyGt(row.quantity, '0') ? split.issued : group.delta;
    if (issued !== 0n) {
      const account =
        tol.issuedVariance === 'consumption'
          ? { mapping: CONSUMPTION_MAPPING }
          : { mapping: VARIANCE_MAPPING };
      await ctx.plugin(accountingRef).postJournal({
        reference: `procurement:variance:${billId}:${group.itemId}`,
        postingDate: match.documentDate,
        source: { type: 'procurement.variance', id: billId },
        lines: [
          withDims({ account, amount: issued }, group.dimensions),
          withDims({ account: { mapping: GRNI_MAPPING }, amount: -issued }, group.dimensions),
        ],
      });
    }
  }
  // Rounding over several bills can leave a minor unit held on a closed order.
  for (const order of closed.values()) await keepReceivedHolds(ctx, order);
  await ctx.emit(billMatched, { billId, matchId: match.id, amount: total.toString() });
}

/**
 * A reversed bill gives back what it consumed, and its order holds that part again. A closed
 * order then holds only what is received and unbilled. The price variance journals and the
 * stock revaluation of the bill are not undone here.
 */
async function unapplyBill(ctx: ServiceContext, billId: string): Promise<void> {
  const match = await matchByBill(ctx, billId);
  if (!match) return;
  const [bill] = await ctx.tx
    .select({ reversalDate: invoice.reversalDate })
    .from(invoice)
    .where(eq(invoice.id, billId));
  const lines = await matchLinesOf(ctx, match.id);
  const orderLines = new Map<string, string>();
  for (const line of lines) {
    if (!line.orderLineId) continue;
    const [orderLine] = await ctx.tx
      .select({ orderId: purchaseOrderLine.orderId })
      .from(purchaseOrderLine)
      .where(eq(purchaseOrderLine.id, line.orderLineId));
    if (orderLine) orderLines.set(line.orderLineId, orderLine.orderId);
  }
  const orders = new Map<string, Awaited<ReturnType<typeof loadOrder>>>();
  for (const orderId of [...new Set(orderLines.values())].sort()) {
    await lockOrder(ctx, orderId);
    orders.set(orderId, await loadOrder(ctx, orderId));
  }
  for (const line of lines) {
    const order = orders.get(orderLines.get(line.orderLineId ?? '') ?? '');
    await ctx.plugin(budgetRef).reverseConsumption({
      date: bill?.reversalDate ?? match.documentDate,
      source: { type: 'procurement.billMatch', id: line.id },
      ...(order && line.orderLineId
        ? { commitment: { sourceId: line.orderLineId, revision: order.revision } }
        : {}),
    });
  }
  for (const order of orders.values()) {
    if (order.status === 'closed') await keepReceivedHolds(ctx, order);
  }
}

export const billReversed = defineListener({
  id: 'procurement.billReversal',
  event: documentReversed,
  mode: 'sync',
  async handler(event, ctx) {
    if (event.payload.documentType !== 'accounting.purchaseBill') return;
    await unapplyBill(ctx, event.payload.documentId);
  },
});

export const billPosted = defineListener({
  id: 'procurement.bill',
  event: documentPosted,
  mode: 'sync',
  async handler(event, ctx) {
    if (event.payload.documentType !== 'accounting.purchaseBill') return;
    await applyBill(ctx, event.payload.documentId);
  },
});

interface PreparedLine {
  receiptLineId: string | null;
  orderLineId: string | null;
  quantity: string;
  unitPrice: bigint;
  orderUnitPrice: bigint;
  description: string | null;
  account: { id: string } | { mapping: string };
  dimensions: Record<string, string>;
  taxCategory: string | null;
  ref: { type: string; id: string };
}

async function prepareBillLine(
  ctx: ServiceContext,
  input: {
    receiptLineId?: string | undefined;
    orderLineId?: string | undefined;
    quantity: string;
    unitPrice: bigint;
  },
): Promise<PreparedLine> {
  const tol = await tolerancesOf(ctx);
  if (input.receiptLineId) {
    const [line] = await ctx.tx
      .select()
      .from(goodsReceiptLine)
      .where(
        and(
          eq(goodsReceiptLine.id, input.receiptLineId),
          eq(goodsReceiptLine.organizationId, ctx.organizationId),
        ),
      );
    if (!line) throw new ProcurementInvalid({ reason: 'receipt_line' });
    const receipt = await loadReceipt(ctx, line.receiptId);
    if (receipt.status !== 'posted') throw new ProcurementInvalid({ reason: 'receipt' });
    return {
      receiptLineId: line.id,
      orderLineId: line.orderLineId,
      quantity: input.quantity,
      unitPrice: input.unitPrice,
      orderUnitPrice: line.unitPrice,
      description: line.description,
      account: { mapping: GRNI_MAPPING },
      dimensions: line.dimensions,
      taxCategory: line.taxCategory,
      ref: { type: 'procurement.receiptLine', id: line.id },
    };
  }
  if (!input.orderLineId) throw new ProcurementInvalid({ reason: 'line' });
  if (tol.billBeforeReceipt !== 'nonStock') throw new ProcurementInvalid({ reason: 'receipt' });
  const [line] = await ctx.tx
    .select()
    .from(purchaseOrderLine)
    .where(
      and(
        eq(purchaseOrderLine.id, input.orderLineId),
        eq(purchaseOrderLine.organizationId, ctx.organizationId),
      ),
    );
  if (!line) throw new ProcurementInvalid({ reason: 'order_line' });
  if (line.itemId && (await isStock(ctx, line.itemId))) {
    throw new ProcurementInvalid({ reason: 'receipt' });
  }
  if (!line.accountId) throw new ProcurementInvalid({ reason: 'account' });
  const order = await loadOrder(ctx, line.orderId);
  if (order.status !== 'open') throw new ProcurementOrderClosed({ orderId: order.id });
  return {
    receiptLineId: null,
    orderLineId: line.id,
    quantity: input.quantity,
    unitPrice: input.unitPrice,
    orderUnitPrice: line.unitPrice,
    description: line.description,
    account: { id: line.accountId },
    dimensions: line.dimensions,
    taxCategory: line.taxCategory,
    ref: { type: 'procurement.orderLine', id: line.id },
  };
}

async function createBillFor(
  ctx: ServiceContext,
  input: {
    id?: string | undefined;
    partyId: string;
    documentDate: string;
    lines: {
      receiptLineId?: string | undefined;
      orderLineId?: string | undefined;
      quantity: string;
      unitPrice: bigint;
    }[];
  },
): Promise<{ matchId: string; billId: string; status: string }> {
  const hash = hashOf(input);
  if (input.id && sameHash(await findMatch(ctx, input.id), hash)) {
    const match = await findMatch(ctx, input.id);
    return { matchId: input.id, billId: match?.billId ?? '', status: 'draft' };
  }
  const prepared = [];
  for (const line of input.lines) prepared.push(await prepareBillLine(ctx, line));
  const orderIds = new Set<string>();
  for (const line of prepared) {
    if (!line.orderLineId) continue;
    const [orderLine] = await ctx.tx
      .select()
      .from(purchaseOrderLine)
      .where(
        and(
          eq(purchaseOrderLine.id, line.orderLineId),
          eq(purchaseOrderLine.organizationId, ctx.organizationId),
        ),
      );
    if (orderLine) orderIds.add(orderLine.orderId);
  }
  for (const orderId of [...orderIds].sort()) await lockOrder(ctx, orderId);
  const currency = await functionalOf(ctx);
  const matchId = input.id ?? uuidv7();
  const billId = uuidv7();
  await ctx.tx.insert(billMatch).values({
    id: matchId,
    organizationId: ctx.organizationId,
    billId,
    partyId: input.partyId,
    documentDate: input.documentDate,
    contentHash: hash,
  });
  let lineNo = 0;
  for (const line of prepared) {
    lineNo += 1;
    await ctx.tx.insert(billMatchLine).values({
      id: uuidv7(),
      billMatchId: matchId,
      organizationId: ctx.organizationId,
      lineNo,
      receiptLineId: line.receiptLineId,
      orderLineId: line.orderLineId,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      amount: minorTimes(line.quantity, line.unitPrice),
      orderUnitPrice: line.orderUnitPrice,
    });
  }
  const bill = await ctx.plugin(accountingRef).createPurchaseBill({
    id: billId,
    partyId: input.partyId,
    documentDate: input.documentDate,
    currency: currency.code,
    source: { type: 'procurement.billMatch', id: matchId },
    lines: prepared.map((line) => ({
      ...(line.description ? { description: line.description } : {}),
      quantity: line.quantity,
      unitPrice: line.unitPrice.toString(),
      amount: minorTimes(line.quantity, line.unitPrice),
      account: line.account,
      ...(line.taxCategory ? { taxCategory: line.taxCategory } : {}),
      ...(Object.keys(line.dimensions).length ? { dimensions: line.dimensions } : {}),
      ref: line.ref,
    })),
  });
  return { matchId, billId: bill.id, status: bill.status };
}

export const billServices = {
  createBill: defineService({
    input: z.object({
      id: Id.optional(),
      partyId: Id,
      documentDate: IsoDate,
      lines: z
        .array(
          z.object({
            receiptLineId: Id.optional(),
            orderLineId: Id.optional(),
            quantity: Qty,
            unitPrice: Money,
          }),
        )
        .min(1)
        .max(400),
    }),
    output: BillOut,
    permission: 'procurement.bill',
    kind: 'mutation',
    handler: (input, ctx) => createBillFor(ctx, input),
  }),

  listSupplierReturns: defineService({
    input: z.object({
      receiptId: Id.optional(),
      status: z.enum(RETURN_STATUSES).optional(),
      ...PageInput,
    }),
    output: pageOutput(
      z.object({
        id: z.string(),
        number: z.string().nullable(),
        status: z.string(),
        receiptId: z.string(),
        postingDate: z.string(),
        debitNoteId: z.string().nullable(),
        lines: z.array(
          z.object({
            id: z.string(),
            receiptLineId: z.string(),
            quantity: z.string(),
            amount: z.bigint(),
            dimensions: z.record(z.string(), z.string()),
          }),
        ),
      }),
    ),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = supplierReturn;
      const l = supplierReturnLine;
      const rl = goodsReceiptLine;
      await requireCursor(ctx, t, input.before);
      const rows = await ctx.tx
        .select()
        .from(t)
        .where(
          and(
            eq(t.organizationId, ctx.organizationId),
            input.receiptId ? eq(t.receiptId, input.receiptId) : undefined,
            input.status ? eq(t.status, input.status) : undefined,
            input.dimensions && Object.keys(input.dimensions).length
              ? exists(
                  ctx.tx
                    .select({ one: sql`1` })
                    .from(l)
                    .innerJoin(rl, eq(rl.id, l.receiptLineId))
                    .where(
                      and(eq(l.returnId, t.id), dimensionsHold(rl.dimensions, input.dimensions)),
                    ),
                )
              : undefined,
            olderThan(ctx, t, input.before),
          ),
        )
        .orderBy(...newestFirst(t))
        .limit(input.limit + 1);
      const page = takePage(rows, input.limit);
      const ids = page.rows.map((r) => r.id);
      const lines = ids.length
        ? await ctx.tx
            .select({ line: l, dimensions: rl.dimensions })
            .from(l)
            .innerJoin(rl, eq(rl.id, l.receiptLineId))
            .where(inArray(l.returnId, ids))
        : [];
      const byReturn = groupBy(lines, (x) => x.line.returnId);
      return {
        items: page.rows.map((r) => ({
          id: r.id,
          number: r.number,
          status: r.status,
          receiptId: r.receiptId,
          postingDate: r.postingDate,
          debitNoteId: r.debitNoteId,
          lines: (byReturn.get(r.id) ?? []).map((x) => ({
            id: x.line.id,
            receiptLineId: x.line.receiptLineId,
            quantity: x.line.quantity,
            amount: x.line.amount,
            dimensions: x.dimensions,
          })),
        })),
        next: page.next,
      };
    },
  }),

  createSupplierReturn: defineService({
    input: z.object({
      id: Id.optional(),
      receiptId: Id,
      postingDate: IsoDate,
      lines: z
        .array(z.object({ receiptLineId: Id, quantity: Qty }))
        .min(1)
        .max(400),
    }),
    output: z.object({
      id: z.string(),
      status: z.string(),
      receiptId: z.string(),
      debitNoteId: z.string().nullable(),
    }),
    permission: 'procurement.bill',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = hashOf(input);
      if (input.id) {
        const [existing] = await ctx.tx
          .select()
          .from(supplierReturn)
          .where(
            and(
              eq(supplierReturn.id, input.id),
              eq(supplierReturn.organizationId, ctx.organizationId),
            ),
          );
        if (existing) {
          if (existing.contentHash !== hash) {
            throw new Conflict({ reason: 'id exists with other content' });
          }
          return {
            id: existing.id,
            status: existing.status,
            receiptId: existing.receiptId,
            debitNoteId: existing.debitNoteId,
          };
        }
      }
      const receipt = await loadReceipt(ctx, input.receiptId);
      if (receipt.status !== 'posted') throw new ProcurementInvalid({ reason: 'receipt' });
      const known = new Map((await receiptLines(ctx, receipt.id)).map((l) => [l.id, l]));
      const id = input.id ?? uuidv7();
      await ctx.tx.insert(supplierReturn).values({
        id,
        organizationId: ctx.organizationId,
        receiptId: receipt.id,
        postingDate: input.postingDate,
        contentHash: hash,
      });
      for (const line of input.lines) {
        const src = known.get(line.receiptLineId);
        if (!src) throw new ProcurementInvalid({ reason: 'receipt_line' });
        const open = new Decimal(src.quantityAccepted).sub(await returnedOf(ctx, src.id));
        if (new Decimal(line.quantity).gt(open))
          throw new ProcurementInvalid({ reason: 'quantity' });
        await ctx.tx.insert(supplierReturnLine).values({
          id: uuidv7(),
          returnId: id,
          organizationId: ctx.organizationId,
          receiptLineId: src.id,
          quantity: line.quantity,
          amount: 0n,
        });
      }
      return { id, status: 'draft', receiptId: receipt.id, debitNoteId: null };
    },
  }),

  postSupplierReturn: defineService({
    input: z.object({ id: Id }),
    output: z.object({
      id: z.string(),
      status: z.string(),
      receiptId: z.string(),
      debitNoteId: z.string().nullable(),
    }),
    permission: 'procurement.bill',
    kind: 'mutation',
    async handler(input, ctx) {
      const [row] = await ctx.tx
        .select()
        .from(supplierReturn)
        .where(
          and(
            eq(supplierReturn.id, input.id),
            eq(supplierReturn.organizationId, ctx.organizationId),
          ),
        )
        .for('update');
      if (!row) throw new ProcurementInvalid({ reason: 'return' });
      if (row.status === 'posted') {
        return {
          id: row.id,
          status: row.status,
          receiptId: row.receiptId,
          debitNoteId: row.debitNoteId,
        };
      }
      const receipt = await loadReceipt(ctx, row.receiptId);
      if (receipt.orderId) await lockOrder(ctx, receipt.orderId);
      const lines = await ctx.tx
        .select()
        .from(supplierReturnLine)
        .where(eq(supplierReturnLine.returnId, row.id));
      const receiptLineOf = new Map((await receiptLines(ctx, receipt.id)).map((l) => [l.id, l]));
      const stock: {
        line: (typeof lines)[number];
        src: NonNullable<ReturnType<typeof receiptLineOf.get>>;
      }[] = [];
      for (const line of lines) {
        const src = receiptLineOf.get(line.receiptLineId);
        if (!src) throw new ProcurementInvalid({ reason: 'receipt_line' });
        if (src.itemId && (await isStock(ctx, src.itemId))) stock.push({ line, src });
      }
      const costs = new Map<string, bigint>();
      if (stock.length) {
        if (!receipt.movementId || !receipt.locationId) {
          throw new ProcurementInvalid({ reason: 'movement' });
        }
        const movement = await ctx.plugin(inventoryRef).createMovement({
          kind: 'supplierReturn',
          locationId: receipt.locationId,
          postingDate: row.postingDate,
          offsetAccount: { mapping: GRNI_MAPPING },
          source: { type: 'procurement.return', id: row.id },
          lines: stock.flatMap(({ line, src }) =>
            src.itemId
              ? [
                  {
                    itemId: src.itemId,
                    quantity: line.quantity,
                    ...(src.unitId ? { unitId: src.unitId } : {}),
                    ...(Object.keys(src.dimensions).length ? { dimensions: src.dimensions } : {}),
                  },
                ]
              : [],
          ),
        });
        const posted = await ctx.plugin(inventoryRef).postMovement({ movementId: movement.id });
        stock.forEach((entry, i) => {
          const value = posted.lines[i]?.value ?? 0n;
          costs.set(entry.line.id, value < 0n ? -value : value);
        });
        await ctx.tx
          .update(supplierReturn)
          .set({ movementId: posted.id })
          .where(eq(supplierReturn.id, row.id));
      }
      const currency = await functionalOf(ctx);
      const noteLines = [];
      let billId: string | null = null;
      // Two lines of one return can name the same receipt line, so they share its running totals.
      const totalsOf = new Map<string, { slices: BilledSlice[]; returned: string }>();
      for (const line of lines) {
        const src = receiptLineOf.get(line.receiptLineId);
        if (!src) continue;
        const totals = totalsOf.get(src.id) ?? {
          slices: await billedSlices(ctx, src.id),
          returned: await returnedOf(ctx, src.id),
        };
        totalsOf.set(src.id, totals);
        const returned = qtyAdd(totals.returned, line.quantity);
        // A stock line costs what its movement took out. Another line costs its receipt price.
        const cost =
          costs.get(line.id) ??
          minorTimes(returned, src.unitPrice) - minorTimes(totals.returned, src.unitPrice);
        totals.returned = returned;
        const dimensions = src.dimensions;
        // A return takes billed units first. Each one goes back at the price of its bill.
        let unbilled = new Decimal(line.quantity);
        let billedAmount = 0n;
        const givenBack = [];
        for (const slice of totals.slices) {
          const quantity = Decimal.min(unbilled, slice.open);
          if (!quantity.gt(0)) continue;
          const before = slice.billed.sub(slice.open);
          // The difference of two running totals, so rounded parts add up to the billed amount.
          const amount =
            minorTimes(before.add(quantity).toString(), slice.unitPrice) -
            minorTimes(before.toString(), slice.unitPrice);
          slice.open = slice.open.sub(quantity);
          unbilled = unbilled.sub(quantity);
          billedAmount += amount;
          billId ??= slice.billId;
          givenBack.push({ quantity: quantity.toString(), unitPrice: slice.unitPrice, amount });
        }
        // Goods received not invoiced gets back the accrual of the unbilled units and the bill
        // value of the others. The rest of the cost is variance.
        const delta = billedAmount + minorTimes(unbilled.toString(), src.unitPrice) - cost;
        if (!src.itemId || !(await isStock(ctx, src.itemId))) {
          if (src.accountId) {
            await ctx.plugin(accountingRef).postJournal({
              reference: `procurement:return:${line.id}:expense`,
              postingDate: row.postingDate,
              source: { type: 'procurement.return', id: line.id },
              lines: [
                withDims({ account: { id: src.accountId }, amount: -cost }, dimensions),
                withDims({ account: { mapping: GRNI_MAPPING }, amount: cost }, dimensions),
              ],
            });
          }
        }
        if (delta !== 0n) {
          await ctx.plugin(accountingRef).postJournal({
            reference: `procurement:return:${line.id}:variance`,
            postingDate: row.postingDate,
            source: { type: 'procurement.variance', id: line.id },
            lines: [
              withDims({ account: { mapping: GRNI_MAPPING }, amount: delta }, dimensions),
              withDims({ account: { mapping: VARIANCE_MAPPING }, amount: -delta }, dimensions),
            ],
          });
        }
        if (!givenBack.length) continue;
        for (const part of givenBack) {
          noteLines.push({
            quantity: part.quantity,
            unitPrice: part.unitPrice.toString(),
            amount: part.amount,
            account: { mapping: GRNI_MAPPING },
            ...(src.description ? { description: src.description } : {}),
            ...(Object.keys(dimensions).length ? { dimensions } : {}),
            ref: { type: 'procurement.receiptLine', id: src.id },
          });
        }
        await ctx.tx
          .update(supplierReturnLine)
          .set({ amount: billedAmount })
          .where(eq(supplierReturnLine.id, line.id));
        const budgetAccount = await budgetAccountId(ctx, src);
        await ctx.plugin(budgetRef).consume({
          date: row.postingDate,
          source: { type: 'procurement.return', id: line.id },
          accountId: budgetAccount,
          amount: -billedAmount,
          dimensions,
        });
      }
      let debitNoteId: string | null = null;
      if (noteLines.length && billId) {
        const note = await ctx.plugin(accountingRef).createDebitNote({
          side: 'purchase',
          partyId: receipt.partyId,
          documentDate: row.postingDate,
          currency: currency.code,
          originalDocumentId: billId,
          source: { type: 'procurement.return', id: row.id },
          lines: noteLines,
        });
        await ctx.plugin(accountingRef).submitDocument({
          documentType: 'accounting.purchaseDebitNote',
          id: note.id,
        });
        debitNoteId = note.id;
      }
      const number = row.number ?? (await nextNumber(ctx, 'procurement.return', row.postingDate));
      await ctx.tx
        .update(supplierReturn)
        .set({ status: 'posted', number, debitNoteId, updatedAt: new Date() })
        .where(eq(supplierReturn.id, row.id));
      if (receipt.orderId) {
        const order = await loadOrder(ctx, receipt.orderId);
        if (order.status === 'closed') await keepReceivedHolds(ctx, order);
      }
      await ctx.emit(returnPosted, { returnId: row.id, receiptId: row.receiptId, debitNoteId });
      return { id: row.id, status: 'posted', receiptId: row.receiptId, debitNoteId };
    },
  }),

  directPurchase: defineService({
    input: z.object({
      id: Id.optional(),
      partyId: Id,
      locationId: Id.optional(),
      postingDate: IsoDate,
      lines: z
        .array(
          z.object({
            itemId: Id.optional(),
            description: z.string().max(500).optional(),
            accountId: Id.optional(),
            quantity: Qty,
            unitId: Id.optional(),
            unitPrice: Money,
            dimensions: Dimensions.optional(),
            taxCategory: z.string().min(1).max(64).optional(),
          }),
        )
        .min(1)
        .max(400),
      payment: z
        .object({
          method: z.enum(['cash', 'transfer', 'cheque', 'other']),
          account: AccountRef,
          chequeNumber: z.string().min(1).max(64).optional(),
        })
        .optional(),
    }),
    output: z.object({
      receiptId: z.string(),
      billId: z.string(),
      paymentId: z.string().nullable(),
    }),
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = hashOf(input);
      if (input.id && sameHash(await findReceiptDirect(ctx, input.id), hash)) {
        return recoverDirect(ctx, input.id);
      }
      const receiptId = input.id ?? uuidv7();
      await ctx.tx.insert(goodsReceipt).values({
        id: receiptId,
        organizationId: ctx.organizationId,
        partyId: input.partyId,
        locationId: input.locationId ?? null,
        postingDate: input.postingDate,
        contentHash: hash,
        customFields: {},
      });
      const receiptLineIds: string[] = [];
      let lineNo = 0;
      for (const line of input.lines) {
        if (!line.itemId && !line.description) throw new ProcurementInvalid({ reason: 'line' });
        lineNo += 1;
        const lineId = uuidv7();
        receiptLineIds.push(lineId);
        await ctx.tx.insert(goodsReceiptLine).values({
          id: lineId,
          receiptId,
          organizationId: ctx.organizationId,
          lineNo,
          itemId: line.itemId ?? null,
          description: line.description ?? null,
          accountId: line.accountId ?? null,
          quantityAccepted: line.quantity,
          quantityRejected: '0',
          unitId: line.unitId ?? null,
          unitPrice: line.unitPrice,
          dimensions: line.dimensions ?? {},
          taxCategory: line.taxCategory ?? null,
        });
      }
      await postReceiptById(ctx, receiptId);
      const bill = await createBillFor(ctx, {
        partyId: input.partyId,
        documentDate: input.postingDate,
        lines: receiptLineIds.map((receiptLineId, i) => {
          const src = input.lines[i];
          if (!src) throw new ProcurementInvalid({ reason: 'line' });
          return { receiptLineId, quantity: src.quantity, unitPrice: src.unitPrice };
        }),
      });
      await ctx.plugin(accountingRef).submitDocument({
        documentType: 'accounting.purchaseBill',
        id: bill.billId,
      });
      let paymentId: string | null = null;
      if (input.payment) {
        const taxes = await ctx.tx
          .select()
          .from(invoiceTaxLine)
          .where(eq(invoiceTaxLine.documentId, bill.billId));
        const goods = input.lines.reduce(
          (sum, line) => sum + minorTimes(line.quantity, line.unitPrice),
          0n,
        );
        const amount = goods + taxes.reduce((sum, tax) => sum + tax.amount, 0n);
        const currency = await functionalOf(ctx);
        const pay = await ctx.plugin(accountingRef).createPayment({
          direction: 'out',
          partyId: input.partyId,
          method: input.payment.method,
          account: input.payment.account,
          amount,
          postingDate: input.postingDate,
          currency: currency.code,
          ...(input.payment.chequeNumber ? { chequeNumber: input.payment.chequeNumber } : {}),
          allocations: [{ documentId: bill.billId, amount }],
        });
        await ctx.plugin(accountingRef).submitDocument({
          documentType: 'accounting.payment',
          id: pay.id,
        });
        paymentId = pay.id;
      }
      return { receiptId, billId: bill.billId, paymentId };
    },
  }),
};

async function findReceiptDirect(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(goodsReceipt)
    .where(and(eq(goodsReceipt.id, id), eq(goodsReceipt.organizationId, ctx.organizationId)));
  return row;
}

async function recoverDirect(ctx: ServiceContext, receiptId: string) {
  const lines = await receiptLines(ctx, receiptId);
  const first = lines[0];
  let billId = '';
  if (first) {
    const [matchLine] = await ctx.tx
      .select({ billId: billMatch.billId })
      .from(billMatchLine)
      .innerJoin(billMatch, eq(billMatch.id, billMatchLine.billMatchId))
      .where(eq(billMatchLine.receiptLineId, first.id));
    billId = matchLine?.billId ?? '';
  }
  const [paid] = billId
    ? await ctx.tx
        .select({ paymentId: paymentAllocation.paymentId })
        .from(paymentAllocation)
        .where(
          and(
            eq(paymentAllocation.organizationId, ctx.organizationId),
            eq(paymentAllocation.documentId, billId),
          ),
        )
        .limit(1)
    : [];
  return { receiptId, billId, paymentId: paid?.paymentId ?? null };
}
