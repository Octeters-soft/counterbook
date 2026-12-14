// SPDX-License-Identifier: MIT
import { defineService, integerInput, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { and, asc, eq, exists, gte, inArray, isNotNull, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  anyLine,
  dimensionsHold,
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
  ProcurementInvalidTransition,
  ProcurementJustificationRequired,
  ProcurementQuotationExpired,
  Qty,
  comparisonApproved,
  requisitionApproved,
} from './model.js';
import {
  BILL_BEFORE,
  COMPARISON_STATUSES,
  ISSUED_VARIANCES,
  QUOTATION_STATUSES,
  REQUISITION_STATUSES,
  RFQ_STATUSES,
  quotationComparison,
  quotationComparisonLine,
  purchaseOrder,
  purchaseOrderLine,
  supplierQuotation,
  supplierQuotationLine,
  purchaseRequisition,
  purchaseRequisitionLine,
  requestForQuotation,
  requestForQuotationLine,
  requestForQuotationSupplier,
  settings,
} from './schema.js';
import {
  budgetAccountId,
  checkSpend,
  comparisonLines,
  functionalOf,
  hashOf,
  loadComparison,
  loadQuotation,
  loadRequisition,
  loadRfq,
  minorTimes,
  nextNumber,
  qtyAdd,
  qtyGt,
  quotationLines,
  requisitionLines,
  requireSupplier,
  contentOf,
  requireVersion,
  rfqLines,
  runChecks,
  runLineChecks,
  sameHash,
  sharedDimensions,
  subjectOf,
  todayOf,
  tolerancesOf,
  transition,
  bump,
} from './support.js';

const LineIn = z.object({
  itemId: Id.optional(),
  description: z.string().max(500).optional(),
  accountId: Id.optional(),
  quantity: Qty,
  unitId: Id.optional(),
  estimatedPrice: Money,
  locationId: Id.optional(),
  dimensions: Dimensions.optional(),
  taxCategory: z.string().min(1).max(64).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

const ReqOut = z.object({
  id: z.string(),
  rowVersion: z.number().int(),
  number: z.string().nullable(),
  status: z.string(),
  documentDate: z.string(),
  neededBy: z.string().nullable(),
  holdReason: z.string().nullable(),
  lines: z.array(
    z.object({
      id: z.string(),
      itemId: z.string().nullable(),
      description: z.string().nullable(),
      accountId: z.string().nullable(),
      quantity: z.string(),
      unitId: z.string().nullable(),
      estimatedPrice: z.bigint(),
      locationId: z.string().nullable(),
      dimensions: z.record(z.string(), z.string()),
      taxCategory: z.string().nullable(),
    }),
  ),
});

function dims(input: { dimensions?: Record<string, string> | undefined }): Record<string, string> {
  return input.dimensions ?? {};
}

type Row<T extends { readonly $inferSelect: unknown }> = T['$inferSelect'];

function shapeRequisition(
  row: Row<typeof purchaseRequisition>,
  lines: readonly Row<typeof purchaseRequisitionLine>[],
) {
  return {
    id: row.id,
    rowVersion: row.rowVersion,
    number: row.number,
    status: row.status,
    documentDate: row.documentDate,
    neededBy: row.neededBy,
    holdReason: row.holdReason,
    lines: lines.map((l) => ({
      id: l.id,
      itemId: l.itemId,
      description: l.description,
      accountId: l.accountId,
      quantity: l.quantity,
      unitId: l.unitId,
      estimatedPrice: l.estimatedPrice,
      locationId: l.locationId,
      dimensions: l.dimensions,
      taxCategory: l.taxCategory,
    })),
  };
}

async function presentRequisition(ctx: ServiceContext, id: string) {
  const row = await loadRequisition(ctx, id, false);
  return shapeRequisition(row, await requisitionLines(ctx, id));
}

async function insertRequisitionLines(
  ctx: ServiceContext,
  id: string,
  lines: readonly z.output<typeof LineIn>[],
): Promise<void> {
  await runLineChecks(
    ctx,
    lines.map((line) => ({
      documentType: 'procurement.requisition',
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
    const parsed = ctx.extensionFields.parse(
      'procurement.requisition_line',
      line.customFields ?? {},
    );
    await ctx.tx.insert(purchaseRequisitionLine).values({
      id: uuidv7(),
      purchaseRequisitionId: id,
      organizationId: ctx.organizationId,
      lineNo,
      itemId: line.itemId ?? null,
      description: line.description ?? null,
      accountId: line.accountId ?? null,
      quantity: line.quantity,
      unitId: line.unitId ?? null,
      estimatedPrice: line.estimatedPrice,
      locationId: line.locationId ?? null,
      dimensions: dims(line),
      taxCategory: line.taxCategory ?? null,
      customFields: parsed.customFields,
    });
  }
}

const RfqLineIn = z.object({
  requisitionLineId: Id.optional(),
  itemId: Id.optional(),
  description: z.string().max(500).optional(),
  accountId: Id.optional(),
  quantity: Qty,
  unitId: Id.optional(),
  locationId: Id.optional(),
  dimensions: Dimensions.optional(),
});

const RfqFields = {
  documentDate: IsoDate,
  requisitionId: Id.optional(),
  supplierIds: z.array(Id).max(50).default([]),
  lines: z.array(RfqLineIn).max(400).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
};

/** The lines and invited suppliers of an RFQ, for a create and for a draft edit. */
async function writeRfqBody(
  ctx: ServiceContext,
  id: string,
  input: z.output<z.ZodObject<typeof RfqFields>>,
): Promise<void> {
  for (const partyId of input.supplierIds) await requireSupplier(ctx, partyId);
  let lines = input.lines ?? [];
  if (input.requisitionId) {
    const req = await loadRequisition(ctx, input.requisitionId);
    if (req.status !== 'approved' && req.status !== 'closed') {
      throw new ProcurementInvalid({ reason: 'requisition' });
    }
    const src = await requisitionLines(ctx, req.id);
    lines = src.map((l) => ({
      requisitionLineId: l.id,
      ...(l.itemId ? { itemId: l.itemId } : {}),
      ...(l.description ? { description: l.description } : {}),
      ...(l.accountId ? { accountId: l.accountId } : {}),
      quantity: l.quantity,
      ...(l.unitId ? { unitId: l.unitId } : {}),
      ...(l.locationId ? { locationId: l.locationId } : {}),
      dimensions: l.dimensions,
    }));
  }
  if (!lines.length) throw new ProcurementInvalid({ reason: 'lines' });
  let lineNo = 0;
  for (const line of lines) {
    lineNo += 1;
    await ctx.tx.insert(requestForQuotationLine).values({
      id: uuidv7(),
      requestForQuotationId: id,
      organizationId: ctx.organizationId,
      lineNo,
      purchaseRequisitionLineId: line.requisitionLineId ?? null,
      itemId: line.itemId ?? null,
      description: line.description ?? null,
      accountId: line.accountId ?? null,
      quantity: line.quantity,
      unitId: line.unitId ?? null,
      locationId: line.locationId ?? null,
      dimensions: dims(line),
    });
  }
  if (input.supplierIds.length) {
    await ctx.tx.insert(requestForQuotationSupplier).values(
      input.supplierIds.map((partyId) => ({
        requestForQuotationId: id,
        partyId,
        organizationId: ctx.organizationId,
      })),
    );
  }
}

const QuotationFields = {
  validUntil: IsoDate,
  leadTimeDays: z.number().int().min(0).max(3650).optional(),
  lines: z
    .array(
      z.object({
        rfqLineId: Id,
        quantity: Qty,
        unitPrice: Money,
        taxCategory: z.string().min(1).max(64).optional(),
        leadTimeDays: z.number().int().min(0).max(3650).optional(),
      }),
    )
    .min(1)
    .max(400),
  customFields: z.record(z.string(), z.unknown()).optional(),
};

/** The RFQ must be sent, and the supplier must be one it invited. */
async function requireInvited(ctx: ServiceContext, rfqId: string, partyId: string): Promise<void> {
  const request = await loadRfq(ctx, rfqId);
  if (request.status !== 'sent') throw new ProcurementInvalid({ reason: 'rfq' });
  const invited = await ctx.tx
    .select()
    .from(requestForQuotationSupplier)
    .where(
      and(
        eq(requestForQuotationSupplier.requestForQuotationId, rfqId),
        eq(requestForQuotationSupplier.partyId, partyId),
      ),
    );
  if (!invited.length) throw new ProcurementInvalid({ reason: 'supplier' });
}

async function insertQuotationLines(
  ctx: ServiceContext,
  quotationId: string,
  rfqId: string,
  lines: readonly z.output<z.ZodObject<typeof QuotationFields>>['lines'][number][],
): Promise<void> {
  const known = new Set((await rfqLines(ctx, rfqId)).map((l) => l.id));
  for (const line of lines) {
    if (!known.has(line.rfqLineId)) throw new ProcurementInvalid({ reason: 'rfq_line' });
    await ctx.tx.insert(supplierQuotationLine).values({
      id: uuidv7(),
      supplierQuotationId: quotationId,
      organizationId: ctx.organizationId,
      requestForQuotationLineId: line.rfqLineId,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      taxCategory: line.taxCategory ?? null,
      leadTimeDays: line.leadTimeDays ?? null,
    });
  }
}

async function approveRequisition(ctx: ServiceContext, id: string) {
  const row = await loadRequisition(ctx, id);
  await ctx.tx
    .update(purchaseRequisition)
    .set({
      status: 'approved',
      holdReason: null,
      updatedAt: new Date(),
      rowVersion: bump(purchaseRequisition),
    })
    .where(eq(purchaseRequisition.id, id));
  await ctx.audit({
    action: 'procurement.requisition.approved',
    entity: { type: 'procurement.requisition', id },
  });
  await ctx.emit(requisitionApproved, { requisitionId: id, number: row.number });
  return presentRequisition(ctx, id);
}

const RfqOut = z.object({
  id: z.string(),
  rowVersion: z.number().int(),
  number: z.string().nullable(),
  status: z.string(),
  documentDate: z.string(),
  supplierIds: z.array(z.string()),
  lines: z.array(
    z.object({
      id: z.string(),
      requisitionLineId: z.string().nullable(),
      requisitionId: z.string().nullable(),
      itemId: z.string().nullable(),
      description: z.string().nullable(),
      accountId: z.string().nullable(),
      quantity: z.string(),
      unitId: z.string().nullable(),
      locationId: z.string().nullable(),
      dimensions: z.record(z.string(), z.string()),
    }),
  ),
});

/** The requisition of each requisition line that these RFQ lines were copied from. */
async function requisitionsOf(
  ctx: ServiceContext,
  lines: readonly Row<typeof requestForQuotationLine>[],
): Promise<ReadonlyMap<string, string>> {
  const ids = lines.flatMap((l) => l.purchaseRequisitionLineId ?? []);
  if (!ids.length) return new Map();
  const rows = await ctx.tx
    .select({
      id: purchaseRequisitionLine.id,
      requisitionId: purchaseRequisitionLine.purchaseRequisitionId,
    })
    .from(purchaseRequisitionLine)
    .where(
      and(
        eq(purchaseRequisitionLine.organizationId, ctx.organizationId),
        inArray(purchaseRequisitionLine.id, ids),
      ),
    );
  return new Map(rows.map((r) => [r.id, r.requisitionId]));
}

function shapeRfq(
  row: Row<typeof requestForQuotation>,
  lines: readonly Row<typeof requestForQuotationLine>[],
  supplierIds: readonly string[],
  requisitions: ReadonlyMap<string, string>,
) {
  return {
    id: row.id,
    rowVersion: row.rowVersion,
    number: row.number,
    status: row.status,
    documentDate: row.documentDate,
    supplierIds: [...supplierIds].sort(),
    lines: lines.map((l) => ({
      id: l.id,
      requisitionLineId: l.purchaseRequisitionLineId,
      requisitionId: requisitions.get(l.purchaseRequisitionLineId ?? '') ?? null,
      itemId: l.itemId,
      description: l.description,
      accountId: l.accountId,
      quantity: l.quantity,
      unitId: l.unitId,
      locationId: l.locationId,
      dimensions: l.dimensions,
    })),
  };
}

async function presentRfq(ctx: ServiceContext, id: string) {
  const row = await loadRfq(ctx, id, false);
  const lines = await rfqLines(ctx, id);
  const suppliers = await ctx.tx
    .select()
    .from(requestForQuotationSupplier)
    .where(eq(requestForQuotationSupplier.requestForQuotationId, id));
  return shapeRfq(
    row,
    lines,
    suppliers.map((s) => s.partyId),
    await requisitionsOf(ctx, lines),
  );
}

const QuoteOut = z.object({
  id: z.string(),
  rowVersion: z.number().int(),
  rfqId: z.string(),
  partyId: z.string(),
  number: z.string().nullable(),
  status: z.string(),
  validUntil: z.string(),
  leadTimeDays: z.number().int().nullable(),
  createdAt: z.date(),
  lines: z.array(
    z.object({
      id: z.string(),
      rfqLineId: z.string(),
      quantity: z.string(),
      unitPrice: z.bigint(),
      taxCategory: z.string().nullable(),
      dimensions: z.record(z.string(), z.string()),
    }),
  ),
});

/** A submitted quotation past `validUntil` reads as expired; the stored status stays submitted. */
function quotationStatus(row: Row<typeof supplierQuotation>, today: string): string {
  return row.status === 'submitted' && row.validUntil < today ? 'expired' : row.status;
}

function shapeQuotation(
  row: Row<typeof supplierQuotation>,
  lines: readonly Row<typeof supplierQuotationLine>[],
  today: string,
  dimensionsOf: ReadonlyMap<string, Record<string, string>>,
) {
  return {
    id: row.id,
    rowVersion: row.rowVersion,
    rfqId: row.requestForQuotationId,
    partyId: row.partyId,
    number: row.number,
    status: quotationStatus(row, today),
    validUntil: row.validUntil,
    leadTimeDays: row.leadTimeDays,
    createdAt: row.createdAt,
    lines: lines.map((l) => ({
      id: l.id,
      rfqLineId: l.requestForQuotationLineId,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      taxCategory: l.taxCategory,
      dimensions: dimensionsOf.get(l.requestForQuotationLineId) ?? {},
    })),
  };
}

async function rfqLineDimensions(ctx: ServiceContext, rfqId: string) {
  return new Map((await rfqLines(ctx, rfqId)).map((l) => [l.id, l.dimensions]));
}

async function presentQuotation(ctx: ServiceContext, id: string) {
  const row = await loadQuotation(ctx, id, false);
  return shapeQuotation(
    row,
    await quotationLines(ctx, id),
    await todayOf(ctx),
    await rfqLineDimensions(ctx, row.requestForQuotationId),
  );
}

const ComparisonOut = z.object({
  id: z.string(),
  rfqId: z.string(),
  number: z.string().nullable(),
  status: z.string(),
  holdReason: z.string().nullable(),
  lines: z.array(
    z.object({
      rfqLineId: z.string(),
      quotationLineId: z.string(),
      quantity: z.string(),
      justification: z.string().nullable(),
      dimensions: z.record(z.string(), z.string()),
    }),
  ),
  orders: z.array(z.object({ id: z.string(), partyId: z.string() })),
});

function shapeComparison(
  row: Row<typeof quotationComparison>,
  lines: readonly Row<typeof quotationComparisonLine>[],
  orders: { id: string; partyId: string }[],
  dimensionsOf: ReadonlyMap<string, Record<string, string>>,
) {
  return {
    id: row.id,
    rfqId: row.requestForQuotationId,
    number: row.number,
    status: row.status,
    holdReason: row.holdReason,
    lines: lines.map((l) => ({
      rfqLineId: l.requestForQuotationLineId,
      quotationLineId: l.supplierQuotationLineId,
      quantity: l.quantity,
      justification: l.justification,
      dimensions: dimensionsOf.get(l.requestForQuotationLineId) ?? {},
    })),
    orders,
  };
}

async function ordersOfComparison(ctx: ServiceContext, comparisonId: string) {
  const rows = await ctx.tx
    .select()
    .from(purchaseOrder)
    .where(
      and(
        eq(purchaseOrder.organizationId, ctx.organizationId),
        eq(purchaseOrder.quotationComparisonId, comparisonId),
      ),
    )
    .orderBy(asc(purchaseOrder.id));
  return rows.map((r) => ({ id: r.id, partyId: r.partyId }));
}

async function awardComparison(ctx: ServiceContext, id: string) {
  const row = await loadComparison(ctx, id);
  const rfq = await loadRfq(ctx, row.requestForQuotationId);
  if (rfq.status !== 'sent') throw new ProcurementInvalid({ reason: 'rfq' });
  const choices = await comparisonLines(ctx, id);
  const today = await todayOf(ctx);
  const rfqRows = await rfqLines(ctx, row.requestForQuotationId);
  const byRfq = new Map(rfqRows.map((l) => [l.id, l]));
  const grouped = new Map<
    string,
    {
      partyId: string;
      lines: {
        rfq: (typeof rfqRows)[number];
        quote: typeof supplierQuotationLine.$inferSelect;
        quantity: string;
      }[];
    }
  >();
  for (const choice of choices) {
    const [quoteLine] = await ctx.tx
      .select()
      .from(supplierQuotationLine)
      .where(
        and(
          eq(supplierQuotationLine.id, choice.supplierQuotationLineId),
          eq(supplierQuotationLine.organizationId, ctx.organizationId),
        ),
      );
    if (!quoteLine) throw new ProcurementInvalid({ reason: 'quotation_line' });
    const quote = await loadQuotation(ctx, quoteLine.supplierQuotationId);
    if (quote.status !== 'submitted') throw new ProcurementInvalid({ reason: 'quotation' });
    if (quote.requestForQuotationId !== row.requestForQuotationId)
      throw new ProcurementInvalid({ reason: 'rfq' });
    const expired = quote.validUntil < today;
    const rivals = await ctx.tx
      .select({
        price: supplierQuotationLine.unitPrice,
        until: supplierQuotation.validUntil,
        status: supplierQuotation.status,
      })
      .from(supplierQuotationLine)
      .innerJoin(
        supplierQuotation,
        eq(supplierQuotation.id, supplierQuotationLine.supplierQuotationId),
      )
      .where(
        and(
          eq(supplierQuotationLine.requestForQuotationLineId, choice.requestForQuotationLineId),
          eq(supplierQuotation.organizationId, ctx.organizationId),
        ),
      );
    const validPrices = rivals
      .filter((r) => r.status === 'submitted' && r.until >= today)
      .map((r) => r.price);
    const lowest = validPrices.reduce(
      (min, p) => (p < min ? p : min),
      validPrices[0] ?? quoteLine.unitPrice,
    );
    const notLowest = validPrices.length > 0 && quoteLine.unitPrice > lowest;
    if ((expired || notLowest) && !choice.justification?.trim()) {
      throw new ProcurementJustificationRequired({ rfqLineId: choice.requestForQuotationLineId });
    }
    const rfqRow = byRfq.get(choice.requestForQuotationLineId);
    if (!rfqRow) throw new ProcurementInvalid({ reason: 'rfq_line' });
    if (qtyGt(choice.quantity, quoteLine.quantity) || qtyGt(choice.quantity, rfqRow.quantity)) {
      throw new ProcurementInvalid({ reason: 'quantity' });
    }
    const bucket = grouped.get(quote.partyId) ?? { partyId: quote.partyId, lines: [] };
    bucket.lines.push({ rfq: rfqRow, quote: quoteLine, quantity: choice.quantity });
    grouped.set(quote.partyId, bucket);
  }
  const orderIds: string[] = [];
  for (const bucket of grouped.values()) {
    await requireSupplier(ctx, bucket.partyId);
    const orderId = uuidv7();
    const views = bucket.lines.map((l) => ({
      documentType: 'procurement.order',
      itemId: l.rfq.itemId,
      accountId: l.rfq.accountId,
      taxCategory: l.quote.taxCategory,
      dimensions: l.rfq.dimensions,
    }));
    await runLineChecks(ctx, views);
    await ctx.tx.insert(purchaseOrder).values({
      id: orderId,
      organizationId: ctx.organizationId,
      partyId: bucket.partyId,
      status: 'draft',
      revision: 1,
      documentDate: today,
      quotationComparisonId: id,
      contentHash: hashOf({
        comparisonId: id,
        partyId: bucket.partyId,
        lines: bucket.lines.map((l) => l.quote.id),
      }),
      createdBy: ctx.actor,
      customFields: {},
    });
    let lineNo = 0;
    for (const line of bucket.lines) {
      lineNo += 1;
      const { customFields } = ctx.extensionFields.parse('procurement.purchase_order_line', {});
      await ctx.tx.insert(purchaseOrderLine).values({
        id: uuidv7(),
        orderId,
        organizationId: ctx.organizationId,
        lineNo,
        purchaseRequisitionLineId: line.rfq.purchaseRequisitionLineId,
        itemId: line.rfq.itemId,
        description: line.rfq.description,
        accountId: line.rfq.accountId,
        quantity: line.quantity,
        unitId: line.rfq.unitId,
        unitPrice: line.quote.unitPrice,
        locationId: line.rfq.locationId,
        dimensions: line.rfq.dimensions,
        taxCategory: line.quote.taxCategory,
        customFields,
      });
    }
    orderIds.push(orderId);
  }
  await ctx.tx
    .update(quotationComparison)
    .set({ status: 'approved', holdReason: null, updatedAt: new Date() })
    .where(eq(quotationComparison.id, id));
  // The award closes the request: no more quotations, and no second comparison.
  await ctx.tx
    .update(requestForQuotation)
    .set({ status: 'closed', updatedAt: new Date(), rowVersion: bump(requestForQuotation) })
    .where(eq(requestForQuotation.id, row.requestForQuotationId));
  await ctx.audit({
    action: 'procurement.comparison.approved',
    entity: { type: 'procurement.comparison', id },
    data: { orderIds },
  });
  await ctx.emit(comparisonApproved, { comparisonId: id, number: row.number, orderIds });
  return {
    id,
    status: 'approved' as const,
    number: row.number,
    holdReason: null,
    orders: await ordersOfComparison(ctx, id),
  };
}

export const documentServices = {
  configure: defineService({
    input: z.object({
      receiptTolerancePct: z.number().int().min(0).max(100).default(0),
      priceTolerancePct: z.number().int().min(0).max(100).default(0),
      priceToleranceAmount: integerInput().pipe(z.bigint().nonnegative()).default(0n),
      issuedVariance: z.enum(ISSUED_VARIANCES).default('priceVariance'),
      billBeforeReceipt: z.enum(BILL_BEFORE).default('never'),
    }),
    output: z.object({
      receiptTolerancePct: z.number(),
      priceTolerancePct: z.number(),
      priceToleranceAmount: z.bigint(),
      issuedVariance: z.enum(ISSUED_VARIANCES),
      billBeforeReceipt: z.enum(BILL_BEFORE),
    }),
    permission: 'procurement.configure',
    kind: 'mutation',
    async handler(input, ctx) {
      await ctx.tx
        .insert(settings)
        .values({ organizationId: ctx.organizationId, ...input })
        .onConflictDoUpdate({
          target: settings.organizationId,
          set: { ...input, updatedAt: new Date() },
        });
      return input;
    },
  }),

  getSettings: defineService({
    input: z.object({}),
    output: z.object({
      receiptTolerancePct: z.number(),
      priceTolerancePct: z.number(),
      priceToleranceAmount: z.bigint(),
      issuedVariance: z.enum(ISSUED_VARIANCES),
      billBeforeReceipt: z.enum(BILL_BEFORE),
    }),
    permission: 'procurement.read',
    kind: 'query',
    handler: (_input, ctx) => tolerancesOf(ctx),
  }),

  createRequisition: defineService({
    input: z.object({
      id: Id.optional(),
      documentDate: IsoDate,
      neededBy: IsoDate.optional(),
      lines: z.array(LineIn).min(1).max(400),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: ReqOut,
    permission: 'procurement.request',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = hashOf(input);
      if (input.id && sameHash(await findRequisition(ctx, input.id), hash)) {
        return presentRequisition(ctx, input.id);
      }
      const id = input.id ?? uuidv7();
      const { customFields } = ctx.extensionFields.parse(
        'procurement.requisition',
        input.customFields ?? {},
      );
      await ctx.tx.insert(purchaseRequisition).values({
        id,
        organizationId: ctx.organizationId,
        documentDate: input.documentDate,
        neededBy: input.neededBy ?? null,
        contentHash: hash,
        createdBy: ctx.actor,
        customFields,
      });
      await insertRequisitionLines(ctx, id, input.lines);
      return presentRequisition(ctx, id);
    },
  }),

  getRequisition: defineService({
    input: z.object({ id: Id }),
    output: ReqOut,
    permission: 'procurement.read',
    kind: 'query',
    handler: (input, ctx) => presentRequisition(ctx, input.id),
  }),

  updateRequisition: defineService({
    input: z.object({
      id: Id,
      rowVersion: z.number().int().positive(),
      documentDate: IsoDate,
      neededBy: IsoDate.optional(),
      lines: z.array(LineIn).min(1).max(400),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: ReqOut,
    permission: 'procurement.request',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadRequisition(ctx, input.id);
      transition(row.id, row.status, 'draft', ['draft']);
      requireVersion(row, input.rowVersion);
      const content = contentOf(input);
      const { customFields } = ctx.extensionFields.parse(
        'procurement.requisition',
        input.customFields ?? {},
      );
      await ctx.tx
        .delete(purchaseRequisitionLine)
        .where(eq(purchaseRequisitionLine.purchaseRequisitionId, row.id));
      await insertRequisitionLines(ctx, row.id, input.lines);
      await ctx.tx
        .update(purchaseRequisition)
        .set({
          documentDate: input.documentDate,
          neededBy: input.neededBy ?? null,
          contentHash: hashOf(content),
          customFields,
          updatedAt: new Date(),
          rowVersion: bump(purchaseRequisition),
        })
        .where(eq(purchaseRequisition.id, row.id));
      await ctx.audit({
        action: 'procurement.requisition.updated',
        entity: { type: 'procurement.requisition', id: row.id },
      });
      return presentRequisition(ctx, row.id);
    },
  }),

  submitRequisition: defineService({
    input: z.object({ id: Id }),
    output: ReqOut,
    permission: 'procurement.request',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadRequisition(ctx, input.id);
      if (row.status === 'approved' || row.status === 'submitted')
        return presentRequisition(ctx, input.id);
      transition(row.id, row.status, 'submitted', ['draft']);
      const lines = await requisitionLines(ctx, row.id);
      const currency = await functionalOf(ctx);
      let total = 0n;
      for (const line of lines) {
        const amount = minorTimes(line.quantity, line.estimatedPrice);
        total += amount;
        const accountId = await budgetAccountId(ctx, line);
        await checkSpend(ctx, {
          date: row.documentDate,
          stage: 'requisition',
          accountId,
          amount,
          dimensions: line.dimensions,
        });
      }
      const number =
        row.number ?? (await nextNumber(ctx, 'procurement.requisition', row.documentDate));
      await ctx.tx
        .update(purchaseRequisition)
        .set({ number, updatedAt: new Date(), rowVersion: bump(purchaseRequisition) })
        .where(eq(purchaseRequisition.id, row.id));
      const decision = await runChecks(
        ctx,
        subjectOf(
          'procurement.requisition',
          row.id,
          number,
          total,
          currency.code,
          row.documentDate,
          ctx.actor,
          { dimensions: sharedDimensions(lines) },
        ),
      );
      await ctx.audit({
        action: 'procurement.requisition.submitted',
        entity: { type: 'procurement.requisition', id: row.id },
        data: { number },
      });
      if (decision.decision === 'hold') {
        await ctx.tx
          .update(purchaseRequisition)
          .set({
            status: 'submitted',
            holdReason: decision.reason ?? null,
            updatedAt: new Date(),
            rowVersion: bump(purchaseRequisition),
          })
          .where(eq(purchaseRequisition.id, row.id));
        return presentRequisition(ctx, row.id);
      }
      return approveRequisition(ctx, row.id);
    },
  }),

  resumeRequisition: defineService({
    input: z.object({
      id: Id,
      decision: z.enum(['approved', 'rejected']),
      reason: z.string().max(500).optional(),
    }),
    output: ReqOut,
    permission: 'procurement.resume',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadRequisition(ctx, input.id);
      transition(row.id, row.status, input.decision, ['submitted']);
      if (input.decision === 'rejected') {
        await ctx.tx
          .update(purchaseRequisition)
          .set({
            status: 'draft',
            holdReason: input.reason ?? null,
            updatedAt: new Date(),
            rowVersion: bump(purchaseRequisition),
          })
          .where(eq(purchaseRequisition.id, row.id));
        return presentRequisition(ctx, row.id);
      }
      return approveRequisition(ctx, row.id);
    },
  }),

  cancelRequisition: defineService({
    input: z.object({ id: Id }),
    output: ReqOut,
    permission: 'procurement.request',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadRequisition(ctx, input.id);
      if (row.status === 'cancelled') return presentRequisition(ctx, row.id);
      transition(row.id, row.status, 'cancelled', ['draft', 'submitted']);
      await ctx.tx
        .update(purchaseRequisition)
        .set({ status: 'cancelled', updatedAt: new Date(), rowVersion: bump(purchaseRequisition) })
        .where(eq(purchaseRequisition.id, row.id));
      return presentRequisition(ctx, row.id);
    },
  }),

  closeRequisition: defineService({
    input: z.object({ id: Id }),
    output: ReqOut,
    permission: 'procurement.request',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadRequisition(ctx, input.id);
      if (row.status === 'closed') return presentRequisition(ctx, row.id);
      transition(row.id, row.status, 'closed', ['approved']);
      await ctx.tx
        .update(purchaseRequisition)
        .set({ status: 'closed', updatedAt: new Date(), rowVersion: bump(purchaseRequisition) })
        .where(eq(purchaseRequisition.id, row.id));
      return presentRequisition(ctx, row.id);
    },
  }),

  createRfq: defineService({
    input: z.object({ id: Id.optional(), ...RfqFields }),
    output: RfqOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = hashOf(input);
      if (input.id && sameHash(await findRfq(ctx, input.id), hash))
        return presentRfq(ctx, input.id);
      const id = input.id ?? uuidv7();
      const { customFields } = ctx.extensionFields.parse(
        'procurement.rfq',
        input.customFields ?? {},
      );
      await ctx.tx.insert(requestForQuotation).values({
        id,
        organizationId: ctx.organizationId,
        documentDate: input.documentDate,
        contentHash: hash,
        customFields,
      });
      await writeRfqBody(ctx, id, input);
      return presentRfq(ctx, id);
    },
  }),

  updateRfq: defineService({
    input: z.object({ id: Id, rowVersion: z.number().int().positive(), ...RfqFields }),
    output: RfqOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadRfq(ctx, input.id);
      transition(row.id, row.status, 'draft', ['draft']);
      requireVersion(row, input.rowVersion);
      const content = contentOf(input);
      const { customFields } = ctx.extensionFields.parse(
        'procurement.rfq',
        input.customFields ?? {},
      );
      await ctx.tx
        .delete(requestForQuotationSupplier)
        .where(eq(requestForQuotationSupplier.requestForQuotationId, row.id));
      await ctx.tx
        .delete(requestForQuotationLine)
        .where(eq(requestForQuotationLine.requestForQuotationId, row.id));
      await writeRfqBody(ctx, row.id, input);
      await ctx.tx
        .update(requestForQuotation)
        .set({
          documentDate: input.documentDate,
          contentHash: hashOf(content),
          customFields,
          updatedAt: new Date(),
          rowVersion: bump(requestForQuotation),
        })
        .where(eq(requestForQuotation.id, row.id));
      await ctx.audit({
        action: 'procurement.rfq.updated',
        entity: { type: 'procurement.rfq', id: row.id },
      });
      return presentRfq(ctx, row.id);
    },
  }),

  cancelRfq: defineService({
    input: z.object({ id: Id, reason: z.string().min(1).max(500) }),
    output: RfqOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadRfq(ctx, input.id);
      if (row.status === 'cancelled') return presentRfq(ctx, row.id);
      transition(row.id, row.status, 'cancelled', ['draft', 'sent']);
      // A held comparison has an open approval request and no way to withdraw it, so it must be
      // rejected first. An approved one has orders.
      const [awarded] = await ctx.tx
        .select({ id: quotationComparison.id })
        .from(quotationComparison)
        .where(
          and(
            eq(quotationComparison.organizationId, ctx.organizationId),
            eq(quotationComparison.requestForQuotationId, row.id),
            inArray(quotationComparison.status, ['submitted', 'approved']),
          ),
        )
        .limit(1);
      if (awarded) {
        throw new ProcurementInvalidTransition({
          documentId: row.id,
          from: row.status,
          to: 'cancelled',
        });
      }
      await ctx.tx
        .update(requestForQuotation)
        .set({
          status: 'cancelled',
          cancelReason: input.reason,
          updatedAt: new Date(),
          rowVersion: bump(requestForQuotation),
        })
        .where(eq(requestForQuotation.id, row.id));
      await ctx.audit({
        action: 'procurement.rfq.cancelled',
        entity: { type: 'procurement.rfq', id: row.id },
        data: { reason: input.reason },
      });
      return presentRfq(ctx, row.id);
    },
  }),

  sendRfq: defineService({
    input: z.object({ id: Id }),
    output: RfqOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadRfq(ctx, input.id);
      if (row.status === 'sent') return presentRfq(ctx, row.id);
      transition(row.id, row.status, 'sent', ['draft']);
      const present = await presentRfq(ctx, row.id);
      if (!present.supplierIds.length) throw new ProcurementInvalid({ reason: 'suppliers' });
      const number = row.number ?? (await nextNumber(ctx, 'procurement.rfq', row.documentDate));
      await ctx.tx
        .update(requestForQuotation)
        .set({
          status: 'sent',
          number,
          updatedAt: new Date(),
          rowVersion: bump(requestForQuotation),
        })
        .where(eq(requestForQuotation.id, row.id));
      await ctx.audit({
        action: 'procurement.rfq.sent',
        entity: { type: 'procurement.rfq', id: row.id },
        data: { number },
      });
      return presentRfq(ctx, row.id);
    },
  }),

  recordQuotation: defineService({
    input: z.object({ id: Id.optional(), rfqId: Id, partyId: Id, ...QuotationFields }),
    output: QuoteOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = hashOf(input);
      if (input.id && sameHash(await findQuotation(ctx, input.id), hash)) {
        return presentQuotation(ctx, input.id);
      }
      await requireSupplier(ctx, input.partyId);
      await requireInvited(ctx, input.rfqId, input.partyId);
      const id = input.id ?? uuidv7();
      const { customFields } = ctx.extensionFields.parse(
        'procurement.quotation',
        input.customFields ?? {},
      );
      await ctx.tx.insert(supplierQuotation).values({
        id,
        organizationId: ctx.organizationId,
        requestForQuotationId: input.rfqId,
        partyId: input.partyId,
        validUntil: input.validUntil,
        leadTimeDays: input.leadTimeDays ?? null,
        contentHash: hash,
        customFields,
      });
      await insertQuotationLines(ctx, id, input.rfqId, input.lines);
      return presentQuotation(ctx, id);
    },
  }),

  updateQuotation: defineService({
    input: z.object({ id: Id, rowVersion: z.number().int().positive(), ...QuotationFields }),
    output: QuoteOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadQuotation(ctx, input.id);
      transition(row.id, row.status, 'draft', ['draft']);
      requireVersion(row, input.rowVersion);
      await requireInvited(ctx, row.requestForQuotationId, row.partyId);
      const fields = contentOf(input);
      const content = { ...fields, rfqId: row.requestForQuotationId, partyId: row.partyId };
      const { customFields } = ctx.extensionFields.parse(
        'procurement.quotation',
        input.customFields ?? {},
      );
      await ctx.tx
        .delete(supplierQuotationLine)
        .where(eq(supplierQuotationLine.supplierQuotationId, row.id));
      await insertQuotationLines(ctx, row.id, row.requestForQuotationId, input.lines);
      await ctx.tx
        .update(supplierQuotation)
        .set({
          validUntil: input.validUntil,
          leadTimeDays: input.leadTimeDays ?? null,
          contentHash: hashOf(content),
          customFields,
          updatedAt: new Date(),
          rowVersion: bump(supplierQuotation),
        })
        .where(eq(supplierQuotation.id, row.id));
      await ctx.audit({
        action: 'procurement.quotation.updated',
        entity: { type: 'procurement.quotation', id: row.id },
      });
      return presentQuotation(ctx, row.id);
    },
  }),

  submitQuotation: defineService({
    input: z.object({ id: Id }),
    output: QuoteOut,
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadQuotation(ctx, input.id);
      if (row.status === 'submitted') return presentQuotation(ctx, row.id);
      transition(row.id, row.status, 'submitted', ['draft']);
      const today = await todayOf(ctx);
      if (row.validUntil < today) throw new ProcurementQuotationExpired({ quotationId: row.id });
      const number = row.number ?? (await nextNumber(ctx, 'procurement.quotation', today));
      await ctx.tx
        .update(supplierQuotation)
        .set({
          status: 'submitted',
          number,
          updatedAt: new Date(),
          rowVersion: bump(supplierQuotation),
        })
        .where(eq(supplierQuotation.id, row.id));
      await ctx.audit({
        action: 'procurement.quotation.submitted',
        entity: { type: 'procurement.quotation', id: row.id },
        data: { number },
      });
      return presentQuotation(ctx, row.id);
    },
  }),

  createComparison: defineService({
    input: z.object({
      id: Id.optional(),
      rfqId: Id,
      lines: z
        .array(
          z.object({
            rfqLineId: Id,
            quotationLineId: Id,
            quantity: Qty,
            justification: z.string().max(2000).optional(),
          }),
        )
        .min(1)
        .max(400),
      customFields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: z.object({
      id: z.string(),
      rfqId: z.string(),
      number: z.string().nullable(),
      status: z.string(),
      holdReason: z.string().nullable(),
    }),
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const hash = hashOf(input);
      if (input.id && sameHash(await findComparison(ctx, input.id), hash)) {
        const row = await loadComparison(ctx, input.id);
        return {
          id: row.id,
          rfqId: row.requestForQuotationId,
          number: row.number,
          status: row.status,
          holdReason: row.holdReason,
        };
      }
      const request = await loadRfq(ctx, input.rfqId);
      if (request.status !== 'sent') throw new ProcurementInvalid({ reason: 'rfq' });
      const expected = new Set((await rfqLines(ctx, input.rfqId)).map((l) => l.id));
      const seen = new Set(input.lines.map((l) => l.rfqLineId));
      if (seen.size !== input.lines.length || seen.size !== expected.size) {
        throw new ProcurementInvalid({ reason: 'lines' });
      }
      for (const id of expected)
        if (!seen.has(id)) throw new ProcurementInvalid({ reason: 'lines' });
      for (const line of input.lines) {
        // The chosen quotation line must be this organization's, quote the same RFQ line, and
        // belong to a submitted quotation (a draft one can still be replaced).
        const [quoted] = await ctx.tx
          .select({
            rfqLineId: supplierQuotationLine.requestForQuotationLineId,
            status: supplierQuotation.status,
          })
          .from(supplierQuotationLine)
          .innerJoin(
            supplierQuotation,
            eq(supplierQuotation.id, supplierQuotationLine.supplierQuotationId),
          )
          .where(
            and(
              eq(supplierQuotationLine.id, line.quotationLineId),
              eq(supplierQuotationLine.organizationId, ctx.organizationId),
            ),
          );
        if (quoted?.rfqLineId !== line.rfqLineId) {
          throw new ProcurementInvalid({ reason: 'quotation_line' });
        }
        if (quoted.status !== 'submitted') throw new ProcurementInvalid({ reason: 'quotation' });
      }
      const id = input.id ?? uuidv7();
      const { customFields } = ctx.extensionFields.parse(
        'procurement.comparison',
        input.customFields ?? {},
      );
      await ctx.tx.insert(quotationComparison).values({
        id,
        organizationId: ctx.organizationId,
        requestForQuotationId: input.rfqId,
        contentHash: hash,
        customFields,
      });
      for (const line of input.lines) {
        await ctx.tx.insert(quotationComparisonLine).values({
          id: uuidv7(),
          quotationComparisonId: id,
          organizationId: ctx.organizationId,
          requestForQuotationLineId: line.rfqLineId,
          supplierQuotationLineId: line.quotationLineId,
          quantity: line.quantity,
          justification: line.justification ?? null,
        });
      }
      const row = await loadComparison(ctx, id);
      return {
        id: row.id,
        rfqId: row.requestForQuotationId,
        number: row.number,
        status: row.status,
        holdReason: row.holdReason,
      };
    },
  }),

  submitComparison: defineService({
    input: z.object({ id: Id }),
    output: z.object({
      id: z.string(),
      status: z.string(),
      number: z.string().nullable(),
      holdReason: z.string().nullable(),
      orders: z.array(z.object({ id: z.string(), partyId: z.string() })),
    }),
    permission: 'procurement.buy',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadComparison(ctx, input.id);
      if (row.status === 'approved') {
        return {
          id: row.id,
          status: row.status,
          number: row.number,
          holdReason: row.holdReason,
          orders: await ordersOfComparison(ctx, row.id),
        };
      }
      if (row.status === 'submitted') {
        return {
          id: row.id,
          status: row.status,
          number: row.number,
          holdReason: row.holdReason,
          orders: [],
        };
      }
      transition(row.id, row.status, 'submitted', ['draft']);
      const rfq = await loadRfq(ctx, row.requestForQuotationId);
      if (rfq.status !== 'sent') throw new ProcurementInvalid({ reason: 'rfq' });
      const today = await todayOf(ctx);
      const number = row.number ?? (await nextNumber(ctx, 'procurement.comparison', today));
      await ctx.tx
        .update(quotationComparison)
        .set({ number, updatedAt: new Date() })
        .where(eq(quotationComparison.id, row.id));
      const choices = await comparisonLines(ctx, row.id);
      const currency = await functionalOf(ctx);
      let total = 0n;
      const suppliers = new Set<string>();
      for (const choice of choices) {
        const [quoteLine] = await ctx.tx
          .select()
          .from(supplierQuotationLine)
          .where(
            and(
              eq(supplierQuotationLine.id, choice.supplierQuotationLineId),
              eq(supplierQuotationLine.organizationId, ctx.organizationId),
            ),
          );
        if (!quoteLine) continue;
        total += minorTimes(choice.quantity, quoteLine.unitPrice);
        const quote = await loadQuotation(ctx, quoteLine.supplierQuotationId, false);
        suppliers.add(quote.partyId);
      }
      const [onlySupplier] = suppliers.size === 1 ? [...suppliers] : [];
      const decision = await runChecks(
        ctx,
        subjectOf(
          'procurement.comparison',
          row.id,
          number,
          total,
          currency.code,
          today,
          ctx.actor,
          {
            dimensions: sharedDimensions(await rfqLines(ctx, row.requestForQuotationId)),
            ...(onlySupplier ? { partyId: onlySupplier } : {}),
          },
        ),
      );
      await ctx.audit({
        action: 'procurement.comparison.submitted',
        entity: { type: 'procurement.comparison', id: row.id },
        data: { number },
      });
      if (decision.decision === 'hold') {
        await ctx.tx
          .update(quotationComparison)
          .set({ status: 'submitted', holdReason: decision.reason ?? null, updatedAt: new Date() })
          .where(eq(quotationComparison.id, row.id));
        return {
          id: row.id,
          status: 'submitted',
          number,
          holdReason: decision.reason ?? null,
          orders: [],
        };
      }
      return awardComparison(ctx, row.id);
    },
  }),

  resumeComparison: defineService({
    input: z.object({
      id: Id,
      decision: z.enum(['approved', 'rejected']),
      reason: z.string().max(500).optional(),
    }),
    output: z.object({
      id: z.string(),
      status: z.string(),
      number: z.string().nullable(),
      holdReason: z.string().nullable(),
      orders: z.array(z.object({ id: z.string(), partyId: z.string() })),
    }),
    permission: 'procurement.resume',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await loadComparison(ctx, input.id);
      transition(row.id, row.status, input.decision, ['submitted']);
      if (input.decision === 'rejected') {
        await ctx.tx
          .update(quotationComparison)
          .set({ status: 'cancelled', holdReason: input.reason ?? null, updatedAt: new Date() })
          .where(eq(quotationComparison.id, row.id));
        return {
          id: row.id,
          status: 'cancelled',
          number: row.number,
          holdReason: input.reason ?? null,
          orders: [],
        };
      }
      return awardComparison(ctx, row.id);
    },
  }),

  getRfq: defineService({
    input: z.object({ id: Id }),
    output: RfqOut,
    permission: 'procurement.read',
    kind: 'query',
    handler: (input, ctx) => presentRfq(ctx, input.id),
  }),

  getQuotation: defineService({
    input: z.object({ id: Id }),
    output: QuoteOut,
    permission: 'procurement.read',
    kind: 'query',
    handler: (input, ctx) => presentQuotation(ctx, input.id),
  }),

  getComparison: defineService({
    input: z.object({ id: Id }),
    output: ComparisonOut,
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const row = await loadComparison(ctx, input.id, false);
      return shapeComparison(
        row,
        await comparisonLines(ctx, row.id),
        await ordersOfComparison(ctx, row.id),
        await rfqLineDimensions(ctx, row.requestForQuotationId),
      );
    },
  }),

  /** Every submitted quotation line per RFQ line, cheapest valid offer first. */
  compareQuotations: defineService({
    input: z.object({ rfqId: Id }),
    output: z.array(
      z.object({
        rfqLineId: z.string(),
        quantity: z.string(),
        offers: z.array(
          z.object({
            quotationId: z.string(),
            quotationLineId: z.string(),
            partyId: z.string(),
            quantity: z.string(),
            unitPrice: z.bigint(),
            amount: z.bigint(),
            leadTimeDays: z.number().int().nullable(),
            validUntil: z.string(),
            status: z.enum(['submitted', 'expired']),
            expired: z.boolean(),
            lowest: z.boolean(),
          }),
        ),
      }),
    ),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const request = await loadRfq(ctx, input.rfqId, false);
      const today = await todayOf(ctx);
      const rows = await ctx.tx
        .select({ line: supplierQuotationLine, quote: supplierQuotation })
        .from(supplierQuotationLine)
        .innerJoin(
          supplierQuotation,
          eq(supplierQuotation.id, supplierQuotationLine.supplierQuotationId),
        )
        .where(
          and(
            eq(supplierQuotation.organizationId, ctx.organizationId),
            eq(supplierQuotation.requestForQuotationId, request.id),
            eq(supplierQuotation.status, 'submitted'),
          ),
        );
      return (await rfqLines(ctx, request.id)).map((rfqRow) => {
        const offers = rows
          .filter((r) => r.line.requestForQuotationLineId === rfqRow.id)
          .map((r) => ({
            quotationId: r.quote.id,
            quotationLineId: r.line.id,
            partyId: r.quote.partyId,
            quantity: r.line.quantity,
            unitPrice: r.line.unitPrice,
            amount: minorTimes(rfqRow.quantity, r.line.unitPrice),
            leadTimeDays: r.line.leadTimeDays ?? r.quote.leadTimeDays,
            validUntil: r.quote.validUntil,
            status: r.quote.validUntil < today ? ('expired' as const) : ('submitted' as const),
            expired: r.quote.validUntil < today,
          }))
          .sort((a, b) =>
            a.expired !== b.expired
              ? Number(a.expired) - Number(b.expired)
              : a.unitPrice < b.unitPrice
                ? -1
                : a.unitPrice > b.unitPrice
                  ? 1
                  : a.quotationLineId.localeCompare(b.quotationLineId),
          );
        const best = offers.find((o) => !o.expired)?.unitPrice;
        return {
          rfqLineId: rfqRow.id,
          quantity: rfqRow.quantity,
          offers: offers.map((o) => ({ ...o, lowest: !o.expired && o.unitPrice === best })),
        };
      });
    },
  }),

  /** Per requisition line: what was asked, what sits on live RFQs, and what is ordered. */
  requisitionStatus: defineService({
    input: z.object({ requisitionId: Id }),
    output: z.object({
      requisitionId: z.string(),
      status: z.string(),
      lines: z.array(
        z.object({
          lineId: z.string(),
          requested: z.string(),
          onRfqs: z.string(),
          ordered: z.string(),
        }),
      ),
    }),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const requisition = await loadRequisition(ctx, input.requisitionId, false);
      const lines = await requisitionLines(ctx, requisition.id);
      const ids = lines.map((l) => l.id);
      const onRfq = ids.length
        ? await ctx.tx
            .select({
              lineId: requestForQuotationLine.purchaseRequisitionLineId,
              quantity: requestForQuotationLine.quantity,
            })
            .from(requestForQuotationLine)
            .innerJoin(
              requestForQuotation,
              eq(requestForQuotation.id, requestForQuotationLine.requestForQuotationId),
            )
            .where(
              and(
                eq(requestForQuotation.organizationId, ctx.organizationId),
                ne(requestForQuotation.status, 'cancelled'),
                inArray(requestForQuotationLine.purchaseRequisitionLineId, ids),
              ),
            )
        : [];
      const onOrder = ids.length
        ? await ctx.tx
            .select({
              lineId: purchaseOrderLine.purchaseRequisitionLineId,
              quantity: purchaseOrderLine.quantity,
            })
            .from(purchaseOrderLine)
            .innerJoin(purchaseOrder, eq(purchaseOrder.id, purchaseOrderLine.orderId))
            .where(
              and(
                eq(purchaseOrder.organizationId, ctx.organizationId),
                // A numbered draft was submitted once: rejected, or under amendment.
                or(
                  inArray(purchaseOrder.status, ['submitted', 'open', 'closed']),
                  and(eq(purchaseOrder.status, 'draft'), isNotNull(purchaseOrder.number)),
                ),
                inArray(purchaseOrderLine.purchaseRequisitionLineId, ids),
              ),
            )
        : [];
      const sum = (rows: readonly { lineId: string | null; quantity: string }[], id: string) =>
        rows.filter((r) => r.lineId === id).reduce((total, r) => qtyAdd(total, r.quantity), '0');
      return {
        requisitionId: requisition.id,
        status: requisition.status,
        lines: lines.map((l) => ({
          lineId: l.id,
          requested: l.quantity,
          onRfqs: sum(onRfq, l.id),
          ordered: sum(onOrder, l.id),
        })),
      };
    },
  }),

  listRequisitions: defineService({
    input: z.object({ status: z.enum(REQUISITION_STATUSES).optional(), ...PageInput }),
    output: pageOutput(ReqOut),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = purchaseRequisition;
      const l = purchaseRequisitionLine;
      await requireCursor(ctx, t, input.before);
      const rows = await ctx.tx
        .select()
        .from(t)
        .where(
          and(
            eq(t.organizationId, ctx.organizationId),
            input.status ? eq(t.status, input.status) : undefined,
            anyLine(ctx, l, eq(l.purchaseRequisitionId, t.id), l.dimensions, input.dimensions),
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
                l.purchaseRequisitionId,
                page.rows.map((r) => r.id),
              ),
            )
            .orderBy(asc(l.lineNo))
        : [];
      const byDoc = groupBy(lines, (x) => x.purchaseRequisitionId);
      return {
        items: page.rows.map((r) => shapeRequisition(r, byDoc.get(r.id) ?? [])),
        next: page.next,
      };
    },
  }),

  listRfqs: defineService({
    input: z.object({
      status: z.enum(RFQ_STATUSES).optional(),
      requisitionId: Id.optional(),
      partyId: Id.optional(),
      ...PageInput,
    }),
    output: pageOutput(RfqOut),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = requestForQuotation;
      const l = requestForQuotationLine;
      const invited = requestForQuotationSupplier;
      await requireCursor(ctx, t, input.before);
      const rows = await ctx.tx
        .select()
        .from(t)
        .where(
          and(
            eq(t.organizationId, ctx.organizationId),
            input.status ? eq(t.status, input.status) : undefined,
            input.partyId
              ? exists(
                  ctx.tx
                    .select({ one: sql`1` })
                    .from(invited)
                    .where(
                      and(
                        eq(invited.requestForQuotationId, t.id),
                        eq(invited.partyId, input.partyId),
                      ),
                    ),
                )
              : undefined,
            input.requisitionId
              ? exists(
                  ctx.tx
                    .select({ one: sql`1` })
                    .from(l)
                    .innerJoin(
                      purchaseRequisitionLine,
                      eq(purchaseRequisitionLine.id, l.purchaseRequisitionLineId),
                    )
                    .where(
                      and(
                        eq(l.requestForQuotationId, t.id),
                        eq(purchaseRequisitionLine.purchaseRequisitionId, input.requisitionId),
                      ),
                    ),
                )
              : undefined,
            anyLine(ctx, l, eq(l.requestForQuotationId, t.id), l.dimensions, input.dimensions),
            olderThan(ctx, t, input.before),
          ),
        )
        .orderBy(...newestFirst(t))
        .limit(input.limit + 1);
      const page = takePage(rows, input.limit);
      const ids = page.rows.map((r) => r.id);
      const lines = ids.length
        ? await ctx.tx
            .select()
            .from(l)
            .where(inArray(l.requestForQuotationId, ids))
            .orderBy(asc(l.lineNo))
        : [];
      const suppliers = ids.length
        ? await ctx.tx.select().from(invited).where(inArray(invited.requestForQuotationId, ids))
        : [];
      const linesBy = groupBy(lines, (x) => x.requestForQuotationId);
      const suppliersBy = groupBy(suppliers, (x) => x.requestForQuotationId);
      const requisitions = await requisitionsOf(ctx, lines);
      return {
        items: page.rows.map((r) =>
          shapeRfq(
            r,
            linesBy.get(r.id) ?? [],
            (suppliersBy.get(r.id) ?? []).map((s) => s.partyId),
            requisitions,
          ),
        ),
        next: page.next,
      };
    },
  }),

  listQuotations: defineService({
    input: z.object({
      rfqId: Id.optional(),
      partyId: Id.optional(),
      status: z.enum(QUOTATION_STATUSES).optional(),
      ...PageInput,
    }),
    output: pageOutput(QuoteOut),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = supplierQuotation;
      const l = supplierQuotationLine;
      const rl = requestForQuotationLine;
      const today = await todayOf(ctx);
      await requireCursor(ctx, t, input.before);
      const byStatus = {
        draft: eq(t.status, 'draft'),
        submitted: and(eq(t.status, 'submitted'), gte(t.validUntil, today)),
        expired: and(eq(t.status, 'submitted'), lt(t.validUntil, today)),
      };
      const rows = await ctx.tx
        .select()
        .from(t)
        .where(
          and(
            eq(t.organizationId, ctx.organizationId),
            input.rfqId ? eq(t.requestForQuotationId, input.rfqId) : undefined,
            input.partyId ? eq(t.partyId, input.partyId) : undefined,
            input.status ? byStatus[input.status] : undefined,
            input.dimensions && Object.keys(input.dimensions).length
              ? exists(
                  ctx.tx
                    .select({ one: sql`1` })
                    .from(l)
                    .innerJoin(rl, eq(rl.id, l.requestForQuotationLineId))
                    .where(
                      and(
                        eq(l.supplierQuotationId, t.id),
                        dimensionsHold(rl.dimensions, input.dimensions),
                      ),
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
        ? await ctx.tx.select().from(l).where(inArray(l.supplierQuotationId, ids))
        : [];
      const rfqIds = [...new Set(page.rows.map((r) => r.requestForQuotationId))];
      const rfqLineRows = rfqIds.length
        ? await ctx.tx.select().from(rl).where(inArray(rl.requestForQuotationId, rfqIds))
        : [];
      const dimensionsOf = new Map(rfqLineRows.map((x) => [x.id, x.dimensions]));
      const linesBy = groupBy(lines, (x) => x.supplierQuotationId);
      return {
        items: page.rows.map((r) =>
          shapeQuotation(r, linesBy.get(r.id) ?? [], today, dimensionsOf),
        ),
        next: page.next,
      };
    },
  }),

  listComparisons: defineService({
    input: z.object({
      rfqId: Id.optional(),
      status: z.enum(COMPARISON_STATUSES).optional(),
      ...PageInput,
    }),
    output: pageOutput(ComparisonOut),
    permission: 'procurement.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = quotationComparison;
      const l = quotationComparisonLine;
      const rl = requestForQuotationLine;
      await requireCursor(ctx, t, input.before);
      const rows = await ctx.tx
        .select()
        .from(t)
        .where(
          and(
            eq(t.organizationId, ctx.organizationId),
            input.rfqId ? eq(t.requestForQuotationId, input.rfqId) : undefined,
            input.status ? eq(t.status, input.status) : undefined,
            input.dimensions && Object.keys(input.dimensions).length
              ? exists(
                  ctx.tx
                    .select({ one: sql`1` })
                    .from(l)
                    .innerJoin(rl, eq(rl.id, l.requestForQuotationLineId))
                    .where(
                      and(
                        eq(l.quotationComparisonId, t.id),
                        dimensionsHold(rl.dimensions, input.dimensions),
                      ),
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
        ? await ctx.tx.select().from(l).where(inArray(l.quotationComparisonId, ids))
        : [];
      const orders = ids.length
        ? await ctx.tx
            .select()
            .from(purchaseOrder)
            .where(
              and(
                eq(purchaseOrder.organizationId, ctx.organizationId),
                inArray(purchaseOrder.quotationComparisonId, ids),
              ),
            )
            .orderBy(asc(purchaseOrder.id))
        : [];
      const rfqIds = [...new Set(page.rows.map((r) => r.requestForQuotationId))];
      const rfqLineRows = rfqIds.length
        ? await ctx.tx.select().from(rl).where(inArray(rl.requestForQuotationId, rfqIds))
        : [];
      const dimensionsOf = new Map(rfqLineRows.map((x) => [x.id, x.dimensions]));
      const linesBy = groupBy(lines, (x) => x.quotationComparisonId);
      const ordersBy = groupBy(orders, (x) => x.quotationComparisonId ?? '');
      return {
        items: page.rows.map((r) =>
          shapeComparison(
            r,
            linesBy.get(r.id) ?? [],
            (ordersBy.get(r.id) ?? []).map((o) => ({ id: o.id, partyId: o.partyId })),
            dimensionsOf,
          ),
        ),
        next: page.next,
      };
    },
  }),
};

async function findRequisition(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(purchaseRequisition)
    .where(
      and(
        eq(purchaseRequisition.id, id),
        eq(purchaseRequisition.organizationId, ctx.organizationId),
      ),
    );
  return row;
}

async function findRfq(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(requestForQuotation)
    .where(
      and(
        eq(requestForQuotation.id, id),
        eq(requestForQuotation.organizationId, ctx.organizationId),
      ),
    );
  return row;
}

async function findQuotation(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(supplierQuotation)
    .where(
      and(eq(supplierQuotation.id, id), eq(supplierQuotation.organizationId, ctx.organizationId)),
    );
  return row;
}

async function findComparison(ctx: ServiceContext, id: string) {
  const [row] = await ctx.tx
    .select()
    .from(quotationComparison)
    .where(
      and(
        eq(quotationComparison.id, id),
        eq(quotationComparison.organizationId, ctx.organizationId),
      ),
    );
  return row;
}
