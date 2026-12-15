// SPDX-License-Identifier: MIT
/** Stock counts: one adjustment in and one out for counted − on hand. */
import { defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { ledgerRef } from '@counterbook/ledger';
import { and, asc, desc, eq, inArray, ne } from 'drizzle-orm';
import { z } from 'zod';
import { findReason } from './accounts.js';
import { insertMovement, nextNumber, postRow, trackedItem } from './engine.js';
import { checkDimensions, stockLocation } from './locations.js';
import {
  countPosted,
  InventoryCountNotFound,
  InventoryCountPending,
  InventoryInvalid,
  InventoryInvalidTransition,
} from './model.js';
import { runSubmissionChecks } from './movements.js';
import { COUNT_STATUSES, stockCountLine, stockCount } from './schema.js';
import {
  fromUnits,
  functionalCurrency,
  latestMovementDate,
  lockStock,
  mulDivHalfEven,
  onHandAt,
  qtyAsset,
  STOCK_BOOK,
  toUnits,
  valueOf,
} from './stock.js';

const Id = z.uuid();
const IsoDate = z.iso.date();
const Quantity = z.string().regex(/^\d{1,14}(\.\d{1,12})?$/);

export const CountOutput = z.object({
  id: z.string(),
  number: z.string().nullable(),
  locationId: z.string(),
  postingDate: z.string(),
  reasonCode: z.string(),
  status: z.enum(COUNT_STATUSES),
  holdReason: z.string().nullable(),
  gainMovementId: z.string().nullable(),
  lossMovementId: z.string().nullable(),
  lines: z.array(
    z.object({
      itemId: z.string(),
      systemQuantity: z.string(),
      countedQuantity: z.string().nullable(),
      unitCost: z.string().nullable(),
      difference: z.string().nullable(),
    }),
  ),
  version: z.number().int(),
});
export type CountOutput = z.output<typeof CountOutput>;

type CountRow = typeof stockCount.$inferSelect;
type StockCountLineRow = typeof stockCountLine.$inferSelect;

const fixed = (v: string | null) => (v === null ? null : new Decimal(v).toFixed(6));

function present(row: CountRow, lines: readonly StockCountLineRow[]): CountOutput {
  return {
    id: row.id,
    number: row.number,
    locationId: row.locationId,
    postingDate: row.postingDate,
    reasonCode: row.reasonCode,
    status: row.status,
    holdReason: row.holdReason,
    gainMovementId: row.gainMovementId,
    lossMovementId: row.lossMovementId,
    lines: lines.map((l) => ({
      itemId: l.itemId,
      systemQuantity: new Decimal(l.systemQuantity).toFixed(6),
      countedQuantity: fixed(l.countedQuantity),
      unitCost: l.unitCost === null ? null : new Decimal(l.unitCost).toString(),
      difference: fixed(l.quantityDifference),
    })),
    version: row.version,
  };
}

async function load(ctx: ServiceContext, id: string, lock = false) {
  const q = ctx.tx
    .select()
    .from(stockCount)
    .where(and(eq(stockCount.organizationId, ctx.organizationId), eq(stockCount.id, id)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new InventoryCountNotFound({ stockCountId: id });
  const lines = await ctx.tx
    .select()
    .from(stockCountLine)
    .where(eq(stockCountLine.stockCountId, id))
    .orderBy(asc(stockCountLine.itemId));
  return { row, lines };
}

function transition(row: CountRow, to: string): never {
  throw new InventoryInvalidTransition({ movementId: row.id, from: row.status, to });
}

/** Items with a quantity at a location. */
async function itemsAt(ctx: ServiceContext, locationId: string): Promise<string[]> {
  const rows = await ctx.plugin(ledgerRef).balances({
    book: STOCK_BOOK,
    accountPrefix: `stock:loc:${locationId}:item:`,
    nonZero: true,
  });
  const ids = new Set<string>();
  for (const r of rows) {
    const itemId = r.account.split(':').at(-1) ?? '';
    if (r.asset === qtyAsset(itemId)) ids.add(itemId);
  }
  return [...ids].sort();
}

/** Locks every item of a count, in the order movements lock them. */
async function lockCountStock(
  ctx: ServiceContext,
  locationId: string,
  lines: readonly StockCountLineRow[],
) {
  for (const itemId of lines.map((l) => l.itemId).sort()) await lockStock(ctx, locationId, itemId);
}

/** Refuses an item that another count at the location is waiting to adjust. */
async function refusePending(
  ctx: ServiceContext,
  row: CountRow,
  lines: readonly StockCountLineRow[],
) {
  const [pending] = await ctx.tx
    .select({ itemId: stockCountLine.itemId, stockCountId: stockCount.id })
    .from(stockCountLine)
    .innerJoin(stockCount, eq(stockCount.id, stockCountLine.stockCountId))
    .where(
      and(
        eq(stockCount.organizationId, ctx.organizationId),
        eq(stockCount.locationId, row.locationId),
        eq(stockCount.status, 'submitted'),
        ne(stockCount.id, row.id),
        inArray(
          stockCountLine.itemId,
          lines.map((l) => l.itemId),
        ),
      ),
    )
    .orderBy(asc(stockCountLine.itemId))
    .limit(1);
  if (pending) throw new InventoryCountPending(pending);
}

/** Scaled units, which may be negative, as a decimal quantity. */
const signedQuantity = (units: bigint) =>
  (units < 0n ? '-' : '') + fromUnits(units < 0n ? -units : units);

async function setDifference(ctx: ServiceContext, countId: string, itemId: string, units: bigint) {
  await ctx.tx
    .update(stockCountLine)
    .set({ quantityDifference: signedQuantity(units) })
    .where(and(eq(stockCountLine.stockCountId, countId), eq(stockCountLine.itemId, itemId)));
}

/**
 * Posts the differences stored at submission. `held` is an approval: the items may have moved
 * since, so the adjustments are dated no earlier than their latest movement.
 */
async function postCount(
  ctx: ServiceContext,
  row: CountRow,
  lines: readonly StockCountLineRow[],
  held = false,
) {
  // Before anything is read: the gain and the loss each lock only their own items.
  await lockCountStock(ctx, row.locationId, lines);
  const currency = await functionalCurrency(ctx);
  interface CountMovementLine {
    lineNo: number;
    itemId: string;
    quantity: string;
    unitId: string;
    quantityInStockUnit: string;
    manualValue?: bigint | null;
  }
  const gains: CountMovementLine[] = [];
  const losses: CountMovementLine[] = [];
  const differences = new Map<string, bigint>();
  let date = row.postingDate;
  for (const l of lines) {
    const info = await trackedItem(ctx, l.itemId);
    const oh = await onHandAt(ctx, row.locationId, l.itemId, currency.asset);
    // A count submitted before differences were stored has none: measure it now.
    const diff =
      l.quantityDifference === null
        ? toUnits(l.countedQuantity ?? '0', l.itemId) - oh.units
        : toUnits(l.quantityDifference, l.itemId);
    differences.set(l.itemId, diff);
    if (diff === 0n) continue;
    if (held) {
      const latest = await latestMovementDate(ctx, row.locationId, l.itemId);
      if (latest && latest > date) date = latest;
    }
    const qty = fromUnits(diff < 0n ? -diff : diff);
    const base = {
      itemId: l.itemId,
      quantity: qty,
      unitId: info.stockUnitId,
      quantityInStockUnit: qty,
    };
    if (diff > 0n) {
      const manualValue =
        l.unitCost !== null
          ? valueOf(qty, l.unitCost, currency.precision)
          : oh.units > 0n
            ? mulDivHalfEven(oh.value, diff, oh.units)
            : null;
      gains.push({ ...base, lineNo: gains.length + 1, manualValue });
    } else {
      losses.push({ ...base, lineNo: losses.length + 1 });
    }
  }
  const post = async (direction: 'in' | 'out', mvLines: CountMovementLine[]) => {
    if (!mvLines.length) return null;
    const { row: mv, lines: inserted } = await insertMovement(
      ctx,
      {
        id: uuidv7(),
        kind: 'adjustment',
        direction,
        number: await nextNumber(ctx, 'adjustment', date),
        status: 'draft',
        locationId: row.locationId,
        postingDate: date,
        reasonCode: row.reasonCode,
        dimensions: row.dimensions,
        sourceType: 'inventory.count',
        sourceId: row.id,
        description: `Count ${row.number ?? row.id}`,
      },
      mvLines,
    );
    await postRow(ctx, mv, inserted);
    return mv.id;
  };
  const gainMovementId = await post('in', gains);
  const lossMovementId = await post('out', losses);
  for (const [itemId, diff] of differences) await setDifference(ctx, row.id, itemId, diff);
  await ctx.tx
    .update(stockCount)
    .set({
      status: 'posted',
      holdReason: null,
      gainMovementId,
      lossMovementId,
      version: row.version + 1,
      updatedAt: new Date(),
    })
    .where(eq(stockCount.id, row.id));
  await ctx.audit({
    action: 'inventory.count.posted',
    entity: { type: 'inventory.count', id: row.id },
    data: { gainMovementId, lossMovementId },
  });
  await ctx.emit(countPosted, { stockCountId: row.id, gainMovementId, lossMovementId });
  const c = await load(ctx, row.id);
  return present(c.row, c.lines);
}

export const countServices = {
  /** Opens a count with the on-hand quantity of the items (default: all with a balance). */
  startCount: defineService({
    input: z.object({
      id: Id.optional(),
      locationId: Id,
      postingDate: IsoDate,
      reasonCode: z.string().min(1).max(32),
      itemIds: z.array(Id).max(400).optional(),
      dimensions: z.record(z.string().min(1).max(64), z.string().min(1).max(255)).optional(),
      description: z.string().max(2000).optional(),
    }),
    output: CountOutput,
    permission: 'inventory.count',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.id) {
        const [existing] = await ctx.tx
          .select()
          .from(stockCount)
          .where(eq(stockCount.id, input.id));
        if (existing) {
          if (existing.organizationId !== ctx.organizationId) {
            throw new InventoryInvalid({ reason: 'stock_count_id_taken' });
          }
          const c = await load(ctx, existing.id);
          return present(c.row, c.lines);
        }
      }
      await stockLocation(ctx, input.locationId);
      const reason = await findReason(ctx, input.reasonCode);
      if (reason.direction !== 'both') throw new InventoryInvalid({ reason: 'reason_direction' });
      if (input.dimensions) await checkDimensions(ctx, input.dimensions);
      const currency = await functionalCurrency(ctx);
      const itemIds = [...new Set(input.itemIds ?? (await itemsAt(ctx, input.locationId)))];
      const id = input.id ?? uuidv7();
      await ctx.tx.insert(stockCount).values({
        id,
        organizationId: ctx.organizationId,
        locationId: input.locationId,
        postingDate: input.postingDate,
        reasonCode: input.reasonCode,
        dimensions: input.dimensions ?? {},
        description: input.description ?? null,
        createdBy: ctx.actor,
      });
      for (const itemId of itemIds) {
        await trackedItem(ctx, itemId);
        const oh = await onHandAt(ctx, input.locationId, itemId, currency.asset);
        await ctx.tx.insert(stockCountLine).values({
          stockCountId: id,
          itemId,
          organizationId: ctx.organizationId,
          systemQuantity: fromUnits(oh.units),
        });
      }
      const c = await load(ctx, id);
      return present(c.row, c.lines);
    },
  }),

  /** Records counted quantities (stock unit); an item not on the count is added. */
  recordCount: defineService({
    input: z.object({
      stockCountId: Id,
      lines: z
        .array(z.object({ itemId: Id, countedQuantity: Quantity, unitCost: Quantity.optional() }))
        .min(1)
        .max(400),
    }),
    output: CountOutput,
    permission: 'inventory.count',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await load(ctx, input.stockCountId, true);
      if (row.status !== 'draft') transition(row, 'draft');
      const currency = await functionalCurrency(ctx);
      for (const l of input.lines) {
        toUnits(l.countedQuantity, l.itemId);
        if (!lines.some((x) => x.itemId === l.itemId)) {
          await trackedItem(ctx, l.itemId);
          const oh = await onHandAt(ctx, row.locationId, l.itemId, currency.asset);
          await ctx.tx.insert(stockCountLine).values({
            stockCountId: row.id,
            itemId: l.itemId,
            organizationId: ctx.organizationId,
            systemQuantity: fromUnits(oh.units),
          });
        }
        await ctx.tx
          .update(stockCountLine)
          .set({ countedQuantity: l.countedQuantity, unitCost: l.unitCost ?? null })
          .where(and(eq(stockCountLine.stockCountId, row.id), eq(stockCountLine.itemId, l.itemId)));
      }
      await ctx.tx
        .update(stockCount)
        .set({ version: row.version + 1, updatedAt: new Date() })
        .where(eq(stockCount.id, row.id));
      const c = await load(ctx, row.id);
      return present(c.row, c.lines);
    },
  }),

  /** Runs the submission checks (approval) and posts unless held. */
  submitCount: defineService({
    input: z.object({ stockCountId: Id }),
    output: CountOutput,
    permission: 'inventory.count',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await load(ctx, input.stockCountId, true);
      if (row.status === 'posted' || row.status === 'submitted') return present(row, lines);
      if (row.status !== 'draft') transition(row, 'submitted');
      if (lines.some((l) => l.countedQuantity === null)) {
        throw new InventoryInvalid({ reason: 'uncounted_lines' });
      }
      const number = row.number ?? (await nextNumber(ctx, 'count', row.postingDate));
      const [submitted] = await ctx.tx
        .update(stockCount)
        .set({ status: 'submitted', number, version: row.version + 1, updatedAt: new Date() })
        .where(eq(stockCount.id, row.id))
        .returning();
      if (!submitted) throw new InventoryCountNotFound({ stockCountId: row.id });
      await lockCountStock(ctx, row.locationId, lines);
      await refusePending(ctx, row, lines);
      const currency = await functionalCurrency(ctx);
      let amount = 0n;
      for (const l of lines) {
        const oh = await onHandAt(ctx, row.locationId, l.itemId, currency.asset);
        const diff = toUnits(l.countedQuantity ?? '0', l.itemId) - oh.units;
        await setDifference(ctx, row.id, l.itemId, diff);
        const abs = diff < 0n ? -diff : diff;
        // Valued as `postCount` posts it: found stock with a unit cost, at that cost.
        if (diff > 0n && l.unitCost !== null) {
          amount += valueOf(fromUnits(abs), l.unitCost, currency.precision);
        } else if (oh.units > 0n) {
          amount += mulDivHalfEven(oh.value, abs, oh.units);
        }
      }
      const { lines: measured } = await load(ctx, row.id);
      const reason = await runSubmissionChecks(ctx, {
        documentType: 'inventory.count',
        documentId: row.id,
        number,
        amount,
        currency: currency.code,
        dimensions: row.dimensions,
        postingDate: row.postingDate,
        createdBy: row.createdBy,
      });
      if (reason !== undefined) {
        const [held] = await ctx.tx
          .update(stockCount)
          .set({ holdReason: reason, version: submitted.version + 1 })
          .where(eq(stockCount.id, row.id))
          .returning();
        return present(held ?? submitted, measured);
      }
      return postCount(ctx, submitted, measured);
    },
  }),

  resumeCount: defineService({
    input: z.object({
      stockCountId: Id,
      outcome: z.enum(['approved', 'rejected']),
      reason: z.string().max(500).optional(),
    }),
    output: CountOutput,
    permission: 'inventory.resume',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await load(ctx, input.stockCountId, true);
      if (row.status !== 'submitted')
        transition(row, input.outcome === 'approved' ? 'posted' : 'draft');
      await ctx.audit({
        action: `inventory.count.${input.outcome}`,
        entity: { type: 'inventory.count', id: row.id },
        data: { reason: input.reason ?? null },
      });
      if (input.outcome === 'approved') return postCount(ctx, row, lines, true);
      // Counted again, not resubmitted: the old figures predate anything that has moved since.
      await ctx.tx
        .update(stockCountLine)
        .set({ countedQuantity: null, quantityDifference: null })
        .where(eq(stockCountLine.stockCountId, row.id));
      await ctx.tx
        .update(stockCount)
        .set({ status: 'draft', holdReason: input.reason ?? null, version: row.version + 1 })
        .where(eq(stockCount.id, row.id));
      const c = await load(ctx, row.id);
      return present(c.row, c.lines);
    },
  }),

  cancelCount: defineService({
    input: z.object({ stockCountId: Id }),
    output: CountOutput,
    permission: 'inventory.count',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await load(ctx, input.stockCountId, true);
      if (row.status === 'cancelled') return present(row, lines);
      if (row.status !== 'draft' && row.status !== 'submitted') transition(row, 'cancelled');
      const [cancelled] = await ctx.tx
        .update(stockCount)
        .set({ status: 'cancelled', version: row.version + 1, updatedAt: new Date() })
        .where(eq(stockCount.id, row.id))
        .returning();
      return present(cancelled ?? row, lines);
    },
  }),

  getCount: defineService({
    input: z.object({ stockCountId: Id }),
    output: CountOutput,
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const c = await load(ctx, input.stockCountId);
      return present(c.row, c.lines);
    },
  }),

  listCounts: defineService({
    input: z.object({ locationId: Id.optional(), status: z.enum(COUNT_STATUSES).optional() }),
    output: z.array(CountOutput),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const rows = await ctx.tx
        .select()
        .from(stockCount)
        .where(eq(stockCount.organizationId, ctx.organizationId))
        .orderBy(desc(stockCount.id))
        .limit(200);
      const out = [];
      for (const r of rows) {
        if (input.locationId && r.locationId !== input.locationId) continue;
        if (input.status && r.status !== input.status) continue;
        const c = await load(ctx, r.id);
        out.push(present(c.row, c.lines));
      }
      return out;
    },
  }),
};
