// SPDX-License-Identifier: MIT
import { accountingRef } from '@counterbook/accounting';
import { invoice } from '@counterbook/accounting/schema';
import { defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { inventoryRef } from '@counterbook/inventory';
import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import { z } from 'zod';
import {
  anyLine,
  groupBy,
  newestFirst,
  olderThan,
  PageInput,
  pageOutput,
  requireCursor,
  takePage,
} from './lists.js';
import {
  GRNI_MAPPING,
  Id,
  IsoDate,
  ProcurementInvalid,
  ProcurementOrderClosed,
  ProcurementOverReceipt,
  Qty,
  receiptPosted,
} from './model.js';
import {
  RECEIPT_STATUSES,
  billMatch,
  billMatchLine,
  goodsReceipt,
  goodsReceiptLine,
} from './schema.js';
import {
  acceptedOf,
  hashOf,
  isStock,
  keepReceivedHolds,
  loadOrder,
  loadReceipt,
  lockOrder,
  minorTimes,
  nextNumber,
  orderLines,
  qtyAdd,
  qtyGt,
  receiptCap,
  receiptLines,
  contentOf,
  requireVersion,
  returnedOf,
  sameHash,
  transition,
  tolerancesOf,
  bump,
} from './support.js';

const ReceiptOut = z.object({
  id: z.string(),
  rowVersion: z.number().int(),
  number: z.string().nullable(),
  orderId: z.string().nullable(),
  partyId: z.string(),
  locationId: z.string().nullable(),
  status: z.string(),
  postingDate: z.string(),
  movementId: z.string().nullable(),
  lines: z.array(
    z.object({
      id: z.string(),
      orderLineId: z.string().nullable(),
      itemId: z.string().nullable(),
      accountId: z.string().nullable(),
      quantityAccepted: z.string(),
      quantityRejected: z.string(),
      unitPrice: z.bigint(),
      dimensions: z.record(z.string(), z.string()),
    }),
  ),
});

function shapeReceipt(
  row: typeof goodsReceipt.$inferSelect,
  lines: readonly (typeof goodsReceiptLine.$inferSelect)[],
) {
  return {
    id: row.id,
    rowVersion: row.rowVersion,
    number: row.number,
    orderId: row.orderId,
    partyId: row.partyId,
    locationId: row.locationId,
    status: row.status,
    postingDate: row.postingDate,
    movementId: row.movementId,
    lines: lines.map((l) => ({
      id: l.id,
      orderLineId: l.orderLineId,
      itemId: l.itemId,
      accountId: l.accountId,
      quantityAccepted: l.quantityAccepted,
      quantityRejected: l.quantityRejected,
      unitPrice: l.unitPrice,
      dimensions: l.dimensions,
    })),
  };
}

async function presentReceipt(ctx: ServiceContext, id: string) {
  const row = await loadReceipt(ctx, id, false);
  return shapeReceipt(row, await receiptLines(ctx, id));
}

async function findReceipt(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(goodsReceipt)
    .where(and(eq(goodsReceipt.id, id), eq(goodsReceipt.organizationId, ctx.organizationId)));
  return row;
}

export async function postReceiptById(ctx: ServiceContext, id: string) {
  const row = await loadReceipt(ctx, id);
  if (row.status === 'posted' || row.status === 'reversed') return presentReceipt(ctx, id);
  const lines = await receiptLines(ctx, id);
  if (row.orderId) {
    await lockOrder(ctx, row.orderId);
    const order = await loadOrder(ctx, row.orderId);
    if (order.status !== 'open') throw new ProcurementOrderClosed({ orderId: order.id });
    const tol = await tolerancesOf(ctx);
    for (const line of lines) {
      if (!line.orderLineId) continue;
      const ordered = (await orderLines(ctx, order.id)).find((l) => l.id === line.orderLineId);
      if (!ordered) throw new ProcurementInvalid({ reason: 'order_line' });
      const already = await acceptedOf(ctx, line.orderLineId);
      const next = qtyAdd(already, line.quantityAccepted);
      if (qtyGt(next, receiptCap(ordered.quantity, tol.receiptTolerancePct))) {
        throw new ProcurementOverReceipt({ orderLineId: line.orderLineId, quantity: next });
      }
    }
  }
  const stock = [];
  const expense = [];
  for (const line of lines) {
    if (!qtyGt(line.quantityAccepted, '0')) continue;
    const stocked = line.itemId ? await isStock(ctx, line.itemId) : false;
    if (stocked) stock.push(line);
    else expense.push(line);
  }
  if (stock.length && !row.locationId) throw new ProcurementInvalid({ reason: 'location' });
  let movementId: string | null = null;
  if (stock.length && row.locationId) {
    const movement = await ctx.plugin(inventoryRef).createMovement({
      kind: 'receipt',
      locationId: row.locationId,
      postingDate: row.postingDate,
      offsetAccount: { mapping: GRNI_MAPPING },
      source: { type: 'procurement.receipt', id: row.id },
      lines: stock.flatMap((line) => {
        if (!line.itemId) return [];
        const amount = minorTimes(line.quantityAccepted, line.unitPrice);
        return [
          {
            itemId: line.itemId,
            quantity: line.quantityAccepted,
            ...(line.unitId ? { unitId: line.unitId } : {}),
            value: amount,
            ...(Object.keys(line.dimensions).length ? { dimensions: line.dimensions } : {}),
          },
        ];
      }),
    });
    const posted = await ctx.plugin(inventoryRef).postMovement({ movementId: movement.id });
    movementId = posted.id;
  }
  let postedEntryId: string | null = null;
  if (expense.length) {
    const journalLines = expense.flatMap((line) => {
      if (!line.accountId) throw new ProcurementInvalid({ reason: 'account' });
      const amount = minorTimes(line.quantityAccepted, line.unitPrice);
      const dimensions = line.dimensions;
      return [
        {
          account: { id: line.accountId },
          amount,
          ...(Object.keys(dimensions).length ? { dimensions } : {}),
        },
        {
          account: { mapping: GRNI_MAPPING },
          amount: -amount,
          ...(Object.keys(dimensions).length ? { dimensions } : {}),
        },
      ];
    });
    const journal = await ctx.plugin(accountingRef).postJournal({
      reference: `procurement:receipt:${row.id}`,
      postingDate: row.postingDate,
      source: { type: 'procurement.receipt', id: row.id },
      lines: journalLines,
    });
    postedEntryId = journal.postedEntryId;
  }
  const number = row.number ?? (await nextNumber(ctx, 'procurement.receipt', row.postingDate));
  await ctx.tx
    .update(goodsReceipt)
    .set({
      status: 'posted',
      number,
      movementId,
      postedEntryId,
      updatedAt: new Date(),
      rowVersion: bump(goodsReceipt),
    })
    .where(eq(goodsReceipt.id, row.id));
  await ctx.audit({
    action: 'procurement.receipt.posted',
    entity: { type: 'procurement.receipt', id: row.id },
    data: { number },
  });
  await ctx.emit(receiptPosted, { receiptId: row.id, number, orderId: row.orderId });
  return presentReceipt(ctx, row.id);
}

export async function billedQty(ctx: ServiceContext, receiptLineId: string): Promise<string> {
  const rows = await ctx.tx
    .select({ qty: billMatchLine.quantity, status: invoice.status })
    .from(billMatchLine)
    .innerJoin(billMatch, eq(billMatch.id, billMatchLine.billMatchId))
    .innerJoin(invoice, eq(invoice.id, billMatch.billId))
    .where(eq(billMatchLine.receiptLineId, receiptLineId));
  return rows
    .filter((r) => r.status === 'posted' || r.status === 'submitted')
    .reduce((sum, r) => qtyAdd(sum, r.qty), '0');
}

const ReceiptFields = {
  locationId: Id.optional(),
  postingDate: IsoDate,
  lines: z
    .array(
      z.object({
        orderLineId: Id,
        quantityAccepted: Qty,
        quantityRejected: Qty.default('0'),
      }),
    )
    .min(1)
    .max(400),
  customFields: z.record(z.string(), z.unknown()).optional(),
};

async function insertReceiptLines(
  ctx: ServiceContext,
  receiptId: string,
  orderId: string,
  lines: readonly z.output<z.ZodObject<typeof ReceiptFields>>['lines'][number][],
): Promise<void> {
  const known = new Map((await orderLines(ctx, orderId)).map((l) => [l.id, l]));
  let lineNo = 0;
  for (const line of lines) {
    const src = known.get(line.orderLineId);
    if (!src) throw new ProcurementInvalid({ reason: 'order_line' });
    if (!qtyGt(line.quantityAccepted, '0') && !qtyGt(line.quantityRejected, '0')) {
      throw new ProcurementInvalid({ reason: 'quantity' });
    }
    lineNo += 1;
    await ctx.tx.insert(goodsReceiptLine).values({
      id: uuidv7(),
      receiptId,
      organizationId: ctx.organizationId,
      lineNo,
      orderLineId: src.id,
      itemId: src.itemId,
      description: src.description,
      accountId: src.accountId,
      quantityAccepted: line.quantityAccepted,
      quantityRejected: line.quantityRejected,
      unitId: src.unitId,
      unitPrice: src.unitPrice,
      dimensions: src.dimensions,
      taxCategory: src.taxCategory,
    });
  }
}

export const receiptServices = {
  createReceipt: defineService({
    input: z.object({ id: Id.optional(), orderId: Id, ...ReceiptFields }),
    output: ReceiptOut,
    permission: 'procurement.receive',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = hashOf(input);
      if (input.id && sameHash(await findReceipt(ctx, input.id), hash)) {
        return presentReceipt(ctx, input.id);
      }
      const order = await loadOrder(ctx, input.orderId);
      if (order.status !== 'open') throw new ProcurementOrderClosed({ orderId: order.id });
      const id = input.id ?? uuidv7();
      const { customFields } = ctx.extensionFields.parse(
        'procurement.goods_receipt',
        input.customFields ?? {},
      );
      await ctx.tx.insert(goodsReceipt).values({
        id,
        organizationId: ctx.organizationId,
        orderId: order.id,
        partyId: order.partyId,
        locationId: input.locationId ?? null,
        postingDate: input.postingDate,
        contentHash: hash,
        customFields,
      });
      await insertReceiptLines(ctx, id, order.id, input.lines);
      return presentReceipt(ctx, id);
    },
  }),

  updateReceipt: defineService({
    input: z.object({ id: Id, rowVersion: z.number().int().positive(), ...ReceiptFields }),
    output: ReceiptOut,
    permission: 'procurement.receive',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadReceipt(ctx, input.id);
      transition(row.id, row.status, 'draft', ['draft']);
      requireVersion(row, input.rowVersion);
      // A receipt of a direct purchase has no order and is posted at once, so a draft has one.
      if (!row.orderId) throw new ProcurementInvalid({ reason: 'receipt' });
      const order = await loadOrder(ctx, row.orderId);
      if (order.status !== 'open') throw new ProcurementOrderClosed({ orderId: order.id });
      const fields = contentOf(input);
      const content = { ...fields, orderId: row.orderId };
      const { customFields } = ctx.extensionFields.parse(
        'procurement.goods_receipt',
        input.customFields ?? {},
      );
      await ctx.tx.delete(goodsReceiptLine).where(eq(goodsReceiptLine.receiptId, row.id));
      await insertReceiptLines(ctx, row.id, order.id, input.lines);
      await ctx.tx
        .update(goodsReceipt)
        .set({
          locationId: input.locationId ?? null,
          postingDate: input.postingDate,
          contentHash: hashOf(content),
          customFields,
          updatedAt: new Date(),
          rowVersion: bump(goodsReceipt),
        })
        .where(eq(goodsReceipt.id, row.id));
      await ctx.audit({
        action: 'procurement.receipt.updated',
        entity: { type: 'procurement.receipt', id: row.id },
      });
      return presentReceipt(ctx, row.id);
    },
  }),

  listReceipts: defineService({
    input: z.object({
      orderId: Id.optional(),
      partyId: Id.optional(),
      locationId: Id.optional(),
      status: z.enum(RECEIPT_STATUSES).optional(),
      from: IsoDate.optional(),
      to: IsoDate.optional(),
      ...PageInput,
    }),
    output: pageOutput(ReceiptOut),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = goodsReceipt;
      const l = goodsReceiptLine;
      await requireCursor(ctx, t, input.before);
      const rows = await ctx.tx
        .select()
        .from(t)
        .where(
          and(
            eq(t.organizationId, ctx.organizationId),
            input.orderId ? eq(t.orderId, input.orderId) : undefined,
            input.partyId ? eq(t.partyId, input.partyId) : undefined,
            input.locationId ? eq(t.locationId, input.locationId) : undefined,
            input.status ? eq(t.status, input.status) : undefined,
            input.from ? gte(t.postingDate, input.from) : undefined,
            input.to ? lte(t.postingDate, input.to) : undefined,
            anyLine(ctx, l, eq(l.receiptId, t.id), l.dimensions, input.dimensions),
            olderThan(ctx, t, input.before),
          ),
        )
        .orderBy(...newestFirst(t))
        .limit(input.limit + 1);
      const page = takePage(rows, input.limit);
      const lines = page.rows.length
        ? await ctx.tx
            .select()
            .from(l)
            .where(
              inArray(
                l.receiptId,
                page.rows.map((r) => r.id),
              ),
            )
            .orderBy(asc(l.lineNo))
        : [];
      const byReceipt = groupBy(lines, (x) => x.receiptId);
      return {
        items: page.rows.map((r) => shapeReceipt(r, byReceipt.get(r.id) ?? [])),
        next: page.next,
      };
    },
  }),

  postReceipt: defineService({
    input: z.object({ id: Id }),
    output: ReceiptOut,
    permission: 'procurement.receive',
    kind: 'mutation',
    handler: (input, ctx) => postReceiptById(ctx, input.id),
  }),

  reverseReceipt: defineService({
    input: z.object({ id: Id, postingDate: IsoDate.optional() }),
    output: ReceiptOut,
    permission: 'procurement.receive',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadReceipt(ctx, input.id);
      if (row.status === 'reversed') return presentReceipt(ctx, row.id);
      if (row.status !== 'posted') throw new ProcurementInvalid({ reason: 'receipt' });
      if (row.orderId) await lockOrder(ctx, row.orderId);
      const lines = await receiptLines(ctx, row.id);
      for (const line of lines) {
        if (qtyGt(await billedQty(ctx, line.id), '0')) {
          throw new ProcurementInvalid({ reason: 'billed' });
        }
      }
      if (row.movementId) {
        await ctx.plugin(inventoryRef).reverseMovement({
          movementId: row.movementId,
          ...(input.postingDate ? { postingDate: input.postingDate } : {}),
        });
      }
      const expense = [];
      for (const line of lines) {
        if (!qtyGt(line.quantityAccepted, '0')) continue;
        const stocked = line.itemId ? await isStock(ctx, line.itemId) : false;
        if (!stocked) expense.push(line);
      }
      if (expense.length) {
        await ctx.plugin(accountingRef).postJournal({
          reference: `procurement:receipt:${row.id}:reverse`,
          postingDate: input.postingDate ?? row.postingDate,
          source: { type: 'procurement.receipt', id: row.id },
          lines: expense.flatMap((line) => {
            const amount = minorTimes(line.quantityAccepted, line.unitPrice);
            const dimensions = line.dimensions;
            return [
              {
                account: { id: line.accountId ?? '' },
                amount: -amount,
                ...(Object.keys(dimensions).length ? { dimensions } : {}),
              },
              {
                account: { mapping: GRNI_MAPPING },
                amount,
                ...(Object.keys(dimensions).length ? { dimensions } : {}),
              },
            ];
          }),
        });
      }
      await ctx.tx
        .update(goodsReceipt)
        .set({ status: 'reversed', updatedAt: new Date(), rowVersion: bump(goodsReceipt) })
        .where(eq(goodsReceipt.id, row.id));
      if (row.orderId) {
        const order = await loadOrder(ctx, row.orderId);
        if (order.status === 'closed') await keepReceivedHolds(ctx, order);
      }
      return presentReceipt(ctx, row.id);
    },
  }),

  getReceipt: defineService({
    input: z.object({ id: Id }),
    output: ReceiptOut,
    permission: 'procurement.read',
    kind: 'query',
    handler: (input, ctx) => presentReceipt(ctx, input.id),
  }),

  orderStatus: defineService({
    input: z.object({ orderId: Id }),
    output: z.object({
      orderId: z.string(),
      status: z.string(),
      lines: z.array(
        z.object({
          lineId: z.string(),
          ordered: z.string(),
          received: z.string(),
          billed: z.string(),
          returned: z.string(),
        }),
      ),
    }),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const order = await loadOrder(ctx, input.orderId, false);
      const lines = await orderLines(ctx, order.id);
      const receiptIds = await ctx.tx
        .select({ id: goodsReceiptLine.id, orderLineId: goodsReceiptLine.orderLineId })
        .from(goodsReceiptLine)
        .innerJoin(goodsReceipt, eq(goodsReceipt.id, goodsReceiptLine.receiptId))
        .where(and(eq(goodsReceipt.orderId, order.id), eq(goodsReceipt.status, 'posted')));
      const out = [];
      for (const line of lines) {
        const received = await acceptedOf(ctx, line.id);
        const mine = receiptIds.filter((r) => r.orderLineId === line.id).map((r) => r.id);
        let billed = '0';
        let returned = '0';
        for (const receiptLineId of mine) {
          billed = qtyAdd(billed, await billedQty(ctx, receiptLineId));
          returned = qtyAdd(returned, await returnedOf(ctx, receiptLineId));
        }
        out.push({ lineId: line.id, ordered: line.quantity, received, billed, returned });
      }
      return { orderId: order.id, status: order.status, lines: out };
    },
  }),

  openReceipts: defineService({
    input: z.object({ orderId: Id.optional() }),
    output: z.array(
      z.object({
        receiptId: z.string(),
        receiptLineId: z.string(),
        orderLineId: z.string().nullable(),
        openQuantity: z.string(),
      }),
    ),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select({
          receiptId: goodsReceipt.id,
          lineId: goodsReceiptLine.id,
          orderLineId: goodsReceiptLine.orderLineId,
          accepted: goodsReceiptLine.quantityAccepted,
        })
        .from(goodsReceiptLine)
        .innerJoin(goodsReceipt, eq(goodsReceipt.id, goodsReceiptLine.receiptId))
        .where(
          and(
            eq(goodsReceipt.organizationId, ctx.organizationId),
            eq(goodsReceipt.status, 'posted'),
            input.orderId ? eq(goodsReceipt.orderId, input.orderId) : undefined,
          ),
        );
      const out = [];
      for (const row of rows) {
        const billed = await billedQty(ctx, row.lineId);
        const returned = await returnedOf(ctx, row.lineId);
        const open = qtyAdd(row.accepted, '0');
        // A return of billed goods raises a debit note, so it is part of what was billed.
        const used = qtyGt(billed, returned) ? billed : returned;
        if (qtyGt(open, used)) {
          out.push({
            receiptId: row.receiptId,
            receiptLineId: row.lineId,
            orderLineId: row.orderLineId,
            openQuantity: new Decimal(open).sub(used).toString(),
          });
        }
      }
      return out;
    },
  }),
};
