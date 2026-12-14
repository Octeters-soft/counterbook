// SPDX-License-Identifier: MIT
import { budgetRef } from '@counterbook/budget';
import { defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, asc, eq, inArray } from 'drizzle-orm';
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
  Dimensions,
  Id,
  IsoDate,
  Money,
  ProcurementInvalid,
  ProcurementOrderClosed,
  Qty,
  orderClosed,
  orderOpened,
} from './model.js';
import { ORDER_STATUSES, purchaseOrder, purchaseOrderLine } from './schema.js';
import {
  acceptedOf,
  budgetAccountId,
  functionalOf,
  hasDirectBill,
  hashOf,
  keepReceivedHolds,
  loadOrder,
  lockOrder,
  minorTimes,
  nextNumber,
  orderLines,
  requireSupplier,
  contentOf,
  requireVersion,
  runChecks,
  runLineChecks,
  sameHash,
  sharedDimensions,
  subjectOf,
  transition,
  bump,
} from './support.js';

const OrderLineIn = z.object({
  id: Id.optional(),
  requisitionLineId: Id.optional(),
  itemId: Id.optional(),
  description: z.string().max(500).optional(),
  accountId: Id.optional(),
  quantity: Qty,
  unitId: Id.optional(),
  unitPrice: Money,
  locationId: Id.optional(),
  dimensions: Dimensions.optional(),
  taxCategory: z.string().min(1).max(64).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

const LineOut = z.object({
  id: z.string(),
  requisitionLineId: z.string().nullable(),
  itemId: z.string().nullable(),
  description: z.string().nullable(),
  accountId: z.string().nullable(),
  quantity: z.string(),
  unitId: z.string().nullable(),
  unitPrice: z.bigint(),
  locationId: z.string().nullable(),
  dimensions: z.record(z.string(), z.string()),
  taxCategory: z.string().nullable(),
});

const OrderOut = z.object({
  id: z.string(),
  rowVersion: z.number().int(),
  number: z.string().nullable(),
  partyId: z.string(),
  status: z.string(),
  revision: z.number(),
  documentDate: z.string(),
  holdReason: z.string().nullable(),
  comparisonId: z.string().nullable(),
  lines: z.array(LineOut),
});

function dims(input: { dimensions?: Record<string, string> | undefined }): Record<string, string> {
  return input.dimensions ?? {};
}

function shapeOrder(
  row: typeof purchaseOrder.$inferSelect,
  lines: readonly (typeof purchaseOrderLine.$inferSelect)[],
) {
  return {
    id: row.id,
    rowVersion: row.rowVersion,
    number: row.number,
    partyId: row.partyId,
    status: row.status,
    revision: row.revision,
    documentDate: row.documentDate,
    holdReason: row.holdReason,
    comparisonId: row.quotationComparisonId,
    lines: lines.map((l) => ({
      id: l.id,
      requisitionLineId: l.purchaseRequisitionLineId,
      itemId: l.itemId,
      description: l.description,
      accountId: l.accountId,
      quantity: l.quantity,
      unitId: l.unitId,
      unitPrice: l.unitPrice,
      locationId: l.locationId,
      dimensions: l.dimensions,
      taxCategory: l.taxCategory,
    })),
  };
}

async function presentOrder(ctx: ServiceContext, id: string) {
  const row = await loadOrder(ctx, id, false);
  return shapeOrder(row, await orderLines(ctx, id));
}

async function placeHolds(
  ctx: ServiceContext,
  row: { id: string; documentDate: string; revision: number },
  lines: readonly {
    id: string;
    itemId: string | null;
    accountId: string | null;
    quantity: string;
    unitPrice: bigint;
    dimensions: Record<string, string>;
  }[],
): Promise<void> {
  for (const line of lines) {
    const amount = minorTimes(line.quantity, line.unitPrice);
    if (amount <= 0n) continue;
    const accountId = await budgetAccountId(ctx, line);
    await ctx.plugin(budgetRef).commit({
      date: row.documentDate,
      source: { type: 'procurement.orderLine', id: line.id },
      revision: row.revision,
      accountId,
      amount,
      dimensions: line.dimensions,
    });
  }
}

async function releaseLines(
  ctx: ServiceContext,
  lines: readonly { id: string }[],
  revision: number,
): Promise<void> {
  for (const line of lines) {
    await ctx.plugin(budgetRef).releaseCommitment({ sourceId: line.id, revision });
  }
}

/** An order with goods or a bill against it can no longer be changed or withdrawn. */
async function requireUntouched(
  ctx: ServiceContext,
  lines: readonly { id: string }[],
): Promise<void> {
  for (const line of lines) {
    if ((await acceptedOf(ctx, line.id)) !== '0') {
      throw new ProcurementInvalid({ reason: 'received' });
    }
  }
  const ids = lines.map((line) => line.id);
  if (await hasDirectBill(ctx, ids)) throw new ProcurementInvalid({ reason: 'billed' });
}

async function openOrder(ctx: ServiceContext, id: string) {
  const row = await loadOrder(ctx, id);
  const lines = await orderLines(ctx, id);
  await placeHolds(ctx, row, lines);
  await lockOrder(ctx, id);
  const current = await loadOrder(ctx, id);
  if (current.status === 'open') return presentOrder(ctx, id);
  await ctx.tx
    .update(purchaseOrder)
    .set({
      status: 'open',
      holdReason: null,
      updatedAt: new Date(),
      rowVersion: bump(purchaseOrder),
    })
    .where(eq(purchaseOrder.id, id));
  await ctx.audit({
    action: 'procurement.order.opened',
    entity: { type: 'procurement.order', id },
    data: { revision: current.revision },
  });
  await ctx.emit(orderOpened, {
    orderId: id,
    number: current.number,
    partyId: current.partyId,
    revision: current.revision,
  });
  return presentOrder(ctx, id);
}

async function findOrder(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(purchaseOrder)
    .where(and(eq(purchaseOrder.id, id), eq(purchaseOrder.organizationId, ctx.organizationId)));
  return row;
}

async function insertLines(
  ctx: ServiceContext,
  orderId: string,
  lines: readonly z.output<typeof OrderLineIn>[],
): Promise<void> {
  await runLineChecks(
    ctx,
    lines.map((line) => ({
      documentType: 'procurement.order',
      itemId: line.itemId ?? null,
      accountId: line.accountId ?? null,
      taxCategory: line.taxCategory ?? null,
      dimensions: dims(line),
    })),
  );
  let lineNo = 0;
  for (const line of lines) {
    if (!line.itemId && !line.description) throw new ProcurementInvalid({ reason: 'line' });
    lineNo += 1;
    const { customFields } = ctx.extensionFields.parse(
      'procurement.purchase_order_line',
      line.customFields ?? {},
    );
    await ctx.tx.insert(purchaseOrderLine).values({
      id: line.id ?? uuidv7(),
      orderId,
      organizationId: ctx.organizationId,
      lineNo,
      purchaseRequisitionLineId: line.requisitionLineId ?? null,
      itemId: line.itemId ?? null,
      description: line.description ?? null,
      accountId: line.accountId ?? null,
      quantity: line.quantity,
      unitId: line.unitId ?? null,
      unitPrice: line.unitPrice,
      locationId: line.locationId ?? null,
      dimensions: dims(line),
      taxCategory: line.taxCategory ?? null,
      customFields,
    });
  }
}

export const orderServices = {
  createOrder: defineService({
    input: z.object({
      id: Id.optional(),
      partyId: Id,
      documentDate: IsoDate,
      lines: z.array(OrderLineIn).min(1).max(400),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: OrderOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = hashOf(input);
      if (input.id && sameHash(await findOrder(ctx, input.id), hash))
        return presentOrder(ctx, input.id);
      await requireSupplier(ctx, input.partyId);
      const id = input.id ?? uuidv7();
      const { customFields } = ctx.extensionFields.parse(
        'procurement.purchase_order',
        input.customFields ?? {},
      );
      await ctx.tx.insert(purchaseOrder).values({
        id,
        organizationId: ctx.organizationId,
        partyId: input.partyId,
        documentDate: input.documentDate,
        contentHash: hash,
        createdBy: ctx.actor,
        customFields,
      });
      await insertLines(ctx, id, input.lines);
      return presentOrder(ctx, id);
    },
  }),

  getOrder: defineService({
    input: z.object({ id: Id }),
    output: OrderOut,
    permission: 'procurement.read',
    kind: 'query',
    handler: (input, ctx) => presentOrder(ctx, input.id),
  }),

  listOrders: defineService({
    input: z.object({
      status: z.enum(ORDER_STATUSES).optional(),
      partyId: Id.optional(),
      ...PageInput,
    }),
    output: pageOutput(OrderOut),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = purchaseOrder;
      const l = purchaseOrderLine;
      await requireCursor(ctx, t, input.before);
      const rows = await ctx.tx
        .select()
        .from(t)
        .where(
          and(
            eq(t.organizationId, ctx.organizationId),
            input.status ? eq(t.status, input.status) : undefined,
            input.partyId ? eq(t.partyId, input.partyId) : undefined,
            anyLine(ctx, l, eq(l.orderId, t.id), l.dimensions, input.dimensions),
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
                l.orderId,
                page.rows.map((r) => r.id),
              ),
            )
            .orderBy(asc(l.lineNo))
        : [];
      const byOrder = groupBy(lines, (x) => x.orderId);
      return {
        items: page.rows.map((r) => shapeOrder(r, byOrder.get(r.id) ?? [])),
        next: page.next,
      };
    },
  }),

  updateOrder: defineService({
    input: z.object({
      id: Id,
      rowVersion: z.number().int().positive(),
      partyId: Id,
      documentDate: IsoDate,
      lines: z.array(OrderLineIn).min(1).max(400),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: OrderOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadOrder(ctx, input.id);
      transition(row.id, row.status, 'draft', ['draft']);
      requireVersion(row, input.rowVersion);
      // The supplier holds an amended order under its number, so it cannot move to another.
      if (row.revision > 1 && input.partyId !== row.partyId) {
        throw new ProcurementInvalid({ reason: 'party' });
      }
      await requireSupplier(ctx, input.partyId);
      const content = contentOf(input);
      const { customFields } = ctx.extensionFields.parse(
        'procurement.purchase_order',
        input.customFields ?? {},
      );
      await ctx.tx.delete(purchaseOrderLine).where(eq(purchaseOrderLine.orderId, row.id));
      await insertLines(ctx, row.id, input.lines);
      await ctx.tx
        .update(purchaseOrder)
        .set({
          partyId: input.partyId,
          documentDate: input.documentDate,
          contentHash: hashOf(content),
          customFields,
          updatedAt: new Date(),
          rowVersion: bump(purchaseOrder),
        })
        .where(eq(purchaseOrder.id, row.id));
      await ctx.audit({
        action: 'procurement.order.updated',
        entity: { type: 'procurement.order', id: row.id },
      });
      return presentOrder(ctx, row.id);
    },
  }),

  submitOrder: defineService({
    input: z.object({ id: Id }),
    output: OrderOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadOrder(ctx, input.id);
      if (row.status === 'open' || row.status === 'submitted') return presentOrder(ctx, row.id);
      if (row.status === 'closed' || row.status === 'cancelled') {
        throw new ProcurementOrderClosed({ orderId: row.id });
      }
      transition(row.id, row.status, 'open', ['draft']);
      await requireSupplier(ctx, row.partyId);
      const lines = await orderLines(ctx, row.id);
      await runLineChecks(
        ctx,
        lines.map((line) => ({
          documentType: 'procurement.order',
          itemId: line.itemId,
          accountId: line.accountId,
          taxCategory: line.taxCategory,
          dimensions: line.dimensions,
        })),
      );
      const currency = await functionalOf(ctx);
      const total = lines.reduce(
        (sum, line) => sum + minorTimes(line.quantity, line.unitPrice),
        0n,
      );
      const number = row.number ?? (await nextNumber(ctx, 'procurement.order', row.documentDate));
      await ctx.tx
        .update(purchaseOrder)
        .set({ number, updatedAt: new Date(), rowVersion: bump(purchaseOrder) })
        .where(eq(purchaseOrder.id, row.id));
      const decision = await runChecks(
        ctx,
        subjectOf(
          'procurement.order',
          row.id,
          number,
          total,
          currency.code,
          row.documentDate,
          ctx.actor,
          { dimensions: sharedDimensions(lines), partyId: row.partyId },
        ),
      );
      await ctx.audit({
        action: 'procurement.order.submitted',
        entity: { type: 'procurement.order', id: row.id },
        data: { number },
      });
      if (decision.decision === 'hold') {
        await ctx.tx
          .update(purchaseOrder)
          .set({
            status: 'submitted',
            holdReason: decision.reason ?? null,
            updatedAt: new Date(),
            rowVersion: bump(purchaseOrder),
          })
          .where(eq(purchaseOrder.id, row.id));
        return presentOrder(ctx, row.id);
      }
      return openOrder(ctx, row.id);
    },
  }),

  resumeOrder: defineService({
    input: z.object({
      id: Id,
      decision: z.enum(['approved', 'rejected']),
      reason: z.string().max(500).optional(),
    }),
    output: OrderOut,
    permission: 'procurement.resume',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadOrder(ctx, input.id);
      transition(row.id, row.status, input.decision, ['submitted']);
      if (input.decision === 'rejected') {
        await ctx.tx
          .update(purchaseOrder)
          .set({
            status: 'draft',
            holdReason: input.reason ?? null,
            updatedAt: new Date(),
            rowVersion: bump(purchaseOrder),
          })
          .where(eq(purchaseOrder.id, row.id));
        return presentOrder(ctx, row.id);
      }
      return openOrder(ctx, row.id);
    },
  }),

  amendOrder: defineService({
    input: z.object({ id: Id, lines: z.array(OrderLineIn).min(1).max(400) }),
    output: OrderOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadOrder(ctx, input.id);
      if (row.status !== 'open') throw new ProcurementOrderClosed({ orderId: row.id });
      // Fail now: a supplier found blocked at the next submit would leave the order unopened.
      await requireSupplier(ctx, row.partyId);
      const lines = await orderLines(ctx, row.id);
      await requireUntouched(ctx, lines);
      await releaseLines(ctx, lines, row.revision);
      await lockOrder(ctx, row.id);
      await ctx.tx.delete(purchaseOrderLine).where(eq(purchaseOrderLine.orderId, row.id));
      await insertLines(ctx, row.id, input.lines);
      const revision = row.revision + 1;
      await ctx.tx
        .update(purchaseOrder)
        .set({
          status: 'draft',
          holdReason: null,
          revision,
          updatedAt: new Date(),
          rowVersion: bump(purchaseOrder),
        })
        .where(eq(purchaseOrder.id, row.id));
      await ctx.audit({
        action: 'procurement.order.amended',
        entity: { type: 'procurement.order', id: row.id },
        data: { revision },
      });
      return presentOrder(ctx, row.id);
    },
  }),

  closeOrder: defineService({
    input: z.object({ id: Id }),
    output: OrderOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadOrder(ctx, input.id);
      if (row.status === 'closed') return presentOrder(ctx, row.id);
      if (row.status !== 'open') throw new ProcurementOrderClosed({ orderId: row.id });
      await keepReceivedHolds(ctx, row);
      await lockOrder(ctx, row.id);
      await ctx.tx
        .update(purchaseOrder)
        .set({ status: 'closed', updatedAt: new Date(), rowVersion: bump(purchaseOrder) })
        .where(eq(purchaseOrder.id, row.id));
      await ctx.audit({
        action: 'procurement.order.closed',
        entity: { type: 'procurement.order', id: row.id },
      });
      await ctx.emit(orderClosed, { orderId: row.id, number: row.number });
      return presentOrder(ctx, row.id);
    },
  }),

  cancelOrder: defineService({
    input: z.object({ id: Id }),
    output: OrderOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadOrder(ctx, input.id);
      if (row.status === 'cancelled') return presentOrder(ctx, row.id);
      if (row.status === 'closed') throw new ProcurementOrderClosed({ orderId: row.id });
      if (row.status === 'open') {
        const lines = await orderLines(ctx, row.id);
        await requireUntouched(ctx, lines);
        await releaseLines(ctx, lines, row.revision);
      }
      await ctx.tx
        .update(purchaseOrder)
        .set({ status: 'cancelled', updatedAt: new Date(), rowVersion: bump(purchaseOrder) })
        .where(eq(purchaseOrder.id, row.id));
      return presentOrder(ctx, row.id);
    },
  }),
};
