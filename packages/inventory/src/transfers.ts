// SPDX-License-Identifier: MIT
/** Transfers with in-transit. */
import type { AccountRef } from '@counterbook/accounting';
import { defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { findReason, StockAccountResolver } from './accounts.js';
import {
  insertMovement,
  nextNumber,
  postJournal,
  postLedger,
  postRow,
  refKey,
  quantityInStockUnitOf,
  trackedItem,
} from './engine.js';
import type { GlLine } from './engine.js';
import { checkDimensions, findLocation, stockLocation } from './locations.js';
import {
  InventoryInvalid,
  InventoryInvalidTransition,
  InventoryTransferNotFound,
  MAPPING_KEYS,
  transferClosed,
  transferDispatched,
  transferReceived,
} from './model.js';
import { movement, transfer, transferLine, TRANSFER_STATUSES } from './schema.js';
import {
  flowAddress,
  fromUnits,
  functionalCurrency,
  mergeDimensions,
  mulDivHalfEven,
  qtyAsset,
  toUnits,
  transitAddress,
} from './stock.js';

const Id = z.uuid();
const IsoDate = z.iso.date();
const Dimensions = z.record(z.string().min(1).max(64), z.string().min(1).max(255));
const Quantity = z.string().regex(/^\d{1,14}(\.\d{1,12})?$/);

export const TransferOutput = z.object({
  id: z.string(),
  number: z.string().nullable(),
  fromLocationId: z.string(),
  toLocationId: z.string(),
  status: z.enum(TRANSFER_STATUSES),
  postingDate: z.string(),
  dimensions: z.record(z.string(), z.string()),
  description: z.string().nullable(),
  dispatchMovementId: z.string().nullable(),
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      itemId: z.string(),
      quantity: z.string(),
      unitId: z.string(),
      quantityInStockUnit: z.string(),
      dispatchedValue: z.bigint().nullable(),
      receivedQuantity: z.string(),
      receivedValue: z.bigint(),
      writtenOffValue: z.bigint(),
      usesTransit: z.boolean().nullable(),
    }),
  ),
  version: z.number().int(),
});
export type TransferOutput = z.output<typeof TransferOutput>;

type TransferRow = typeof transfer.$inferSelect;
type TransferLineRow = typeof transferLine.$inferSelect;

function present(row: TransferRow, lines: readonly TransferLineRow[]): TransferOutput {
  return {
    id: row.id,
    number: row.number,
    fromLocationId: row.fromLocationId,
    toLocationId: row.toLocationId,
    status: row.status,
    postingDate: row.postingDate,
    dimensions: row.dimensions,
    description: row.description,
    dispatchMovementId: row.dispatchMovementId,
    lines: lines.map((l) => ({
      lineNo: l.lineNo,
      itemId: l.itemId,
      quantity: new Decimal(l.quantity).toFixed(6),
      unitId: l.unitId,
      quantityInStockUnit: new Decimal(l.quantityInStockUnit).toFixed(6),
      dispatchedValue: l.dispatchedValue,
      receivedQuantity: new Decimal(l.receivedQuantity).toFixed(6),
      receivedValue: l.receivedValue,
      writtenOffValue: l.writtenOffValue,
      usesTransit: l.usesTransit,
    })),
    version: row.version,
  };
}

async function load(ctx: ServiceContext, id: string, lock = false) {
  const q = ctx.tx
    .select()
    .from(transfer)
    .where(and(eq(transfer.organizationId, ctx.organizationId), eq(transfer.id, id)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new InventoryTransferNotFound({ transferId: id });
  const lines = await ctx.tx
    .select()
    .from(transferLine)
    .where(eq(transferLine.transferId, id))
    .orderBy(asc(transferLine.lineNo));
  return { row, lines };
}

function transition(row: TransferRow, to: string): never {
  throw new InventoryInvalidTransition({ movementId: row.id, from: row.status, to });
}

const inTransit: AccountRef = { mapping: MAPPING_KEYS.inTransit };

export const transferServices = {
  createTransfer: defineService({
    input: z.object({
      id: Id.optional(),
      fromLocationId: Id,
      toLocationId: Id,
      postingDate: IsoDate,
      dimensions: Dimensions.optional(),
      description: z.string().max(2000).optional(),
      lines: z
        .array(
          z.object({
            itemId: Id,
            quantity: Quantity,
            unitId: Id.optional(),
            reservationId: Id.optional(),
            dimensions: Dimensions.optional(),
          }),
        )
        .min(1)
        .max(400),
    }),
    output: TransferOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.id) {
        const [existing] = await ctx.tx.select().from(transfer).where(eq(transfer.id, input.id));
        if (existing) {
          if (existing.organizationId !== ctx.organizationId) {
            throw new InventoryInvalid({ reason: 'transfer_id_taken' });
          }
          const t = await load(ctx, existing.id);
          return present(t.row, t.lines);
        }
      }
      if (input.fromLocationId === input.toLocationId) {
        throw new InventoryInvalid({ reason: 'same_location' });
      }
      await stockLocation(ctx, input.fromLocationId);
      await stockLocation(ctx, input.toLocationId);
      if (input.dimensions) await checkDimensions(ctx, input.dimensions);
      const id = input.id ?? uuidv7();
      const lines = [];
      let lineNo = 0;
      for (const line of input.lines) {
        lineNo += 1;
        const info = await trackedItem(ctx, line.itemId);
        const unitId = line.unitId ?? info.stockUnitId;
        if (line.dimensions) await checkDimensions(ctx, line.dimensions);
        lines.push({
          transferId: id,
          lineNo,
          organizationId: ctx.organizationId,
          itemId: line.itemId,
          quantity: line.quantity,
          unitId,
          quantityInStockUnit: await quantityInStockUnitOf(ctx, info, line.quantity, unitId),
          reservationId: line.reservationId ?? null,
          dimensions: line.dimensions ?? {},
        });
      }
      await ctx.tx.insert(transfer).values({
        id,
        organizationId: ctx.organizationId,
        fromLocationId: input.fromLocationId,
        toLocationId: input.toLocationId,
        postingDate: input.postingDate,
        dimensions: input.dimensions ?? {},
        description: input.description ?? null,
        createdBy: ctx.actor,
      });
      await ctx.tx.insert(transferLine).values(lines);
      await ctx.audit({
        action: 'inventory.transfer.created',
        entity: { type: 'inventory.transfer', id },
        data: { lines: lines.length },
      });
      const t = await load(ctx, id);
      return present(t.row, t.lines);
    },
  }),

  /** Posts every line from the source to `stock:transit:<id>` at the source's cost. */
  dispatchTransfer: defineService({
    input: z.object({ transferId: Id }),
    output: TransferOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await load(ctx, input.transferId, true);
      if (row.status !== 'draft') {
        if (row.status === 'cancelled') transition(row, 'dispatched');
        return present(row, lines);
      }
      await stockLocation(ctx, row.toLocationId);
      const number = await nextNumber(ctx, 'transfer', row.postingDate);
      const mvId = uuidv7();
      const { row: mv, lines: mvLines } = await insertMovement(
        ctx,
        {
          id: mvId,
          kind: 'transferOut',
          direction: 'out',
          number,
          status: 'draft',
          locationId: row.fromLocationId,
          postingDate: row.postingDate,
          dimensions: row.dimensions,
          sourceType: 'inventory.transfer',
          sourceId: row.id,
          description: row.description,
        },
        lines.map((l) => ({
          lineNo: l.lineNo,
          itemId: l.itemId,
          quantity: l.quantity,
          unitId: l.unitId,
          quantityInStockUnit: l.quantityInStockUnit,
          reservationId: l.reservationId,
          dimensions: l.dimensions,
        })),
      );
      const resolver = new StockAccountResolver(ctx);
      const decided = new Map<number, { from: AccountRef; via: boolean }>();
      const posted = await postRow(ctx, mv, mvLines, {
        counterAddress: transitAddress(row.id),
        gl: async (valued) => {
          const gl: GlLine[] = [];
          for (const v of valued) {
            const info = await trackedItem(ctx, v.line.itemId);
            const to = await resolver.resolve(v.line.itemId, info.categoryId, row.toLocationId);
            // The GL moves only when the two locations use different stock accounts.
            const via = refKey(to) !== refKey(v.stockAccount);
            decided.set(v.line.lineNo, { from: v.stockAccount, via });
            if (via) {
              gl.push(
                { account: inTransit, amount: v.value, dimensions: v.dimensions },
                { account: v.stockAccount, amount: -v.value, dimensions: v.dimensions },
              );
            }
          }
          return gl;
        },
      });
      for (const v of posted.valued) {
        const d = decided.get(v.line.lineNo);
        await ctx.tx
          .update(transferLine)
          .set({
            dispatchedValue: v.value,
            fromAccount: d?.from ?? null,
            usesTransit: d?.via ?? false,
          })
          .where(and(eq(transferLine.transferId, row.id), eq(transferLine.lineNo, v.line.lineNo)));
      }
      await ctx.tx
        .update(transfer)
        .set({
          status: 'dispatched',
          number,
          dispatchMovementId: mvId,
          version: row.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(transfer.id, row.id));
      const total = posted.valued.reduce((t, v) => t + v.value, 0n);
      await ctx.audit({
        action: 'inventory.transfer.dispatched',
        entity: { type: 'inventory.transfer', id: row.id },
        data: { number, value: total.toString() },
      });
      await ctx.emit(transferDispatched, {
        transferId: row.id,
        movementId: mvId,
        value: total.toString(),
      });
      const t = await load(ctx, row.id);
      return present(t.row, t.lines);
    },
  }),

  /**
   * Receives from transit, partly or fully. Value moves in proportion to quantity and the last
   * receipt of a line takes what is left. A FIFO destination opens one layer per line.
   */
  receiveTransfer: defineService({
    input: z.object({
      transferId: Id,
      id: Id.optional(),
      postingDate: IsoDate,
      lines: z.array(z.object({ lineNo: z.number().int().min(1), quantity: Quantity })).optional(),
    }),
    output: TransferOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await load(ctx, input.transferId, true);
      if (input.id) {
        const [existing] = await ctx.tx.select().from(movement).where(eq(movement.id, input.id));
        if (existing) {
          if (existing.sourceId !== row.id || existing.kind !== 'transferIn') {
            throw new InventoryInvalid({ reason: 'movement_id_taken' });
          }
          return present(row, lines);
        }
      }
      if (row.status !== 'dispatched' && row.status !== 'partiallyReceived') {
        transition(row, 'received');
      }
      if (input.postingDate < row.postingDate) {
        throw new InventoryInvalid({ reason: 'received_before_dispatch' });
      }
      const wanted = new Map<number, bigint>();
      for (const l of lines) {
        const out =
          toUnits(l.quantityInStockUnit, l.itemId) - toUnits(l.receivedQuantity, l.itemId);
        if (!input.lines) {
          if (out > 0n) wanted.set(l.lineNo, out);
          continue;
        }
      }
      for (const w of input.lines ?? []) {
        const l = lines.find((x) => x.lineNo === w.lineNo);
        if (!l) throw new InventoryInvalid({ reason: `unknown_line:${String(w.lineNo)}` });
        const units = toUnits(w.quantity, l.itemId);
        if (units <= 0n) continue;
        wanted.set(w.lineNo, (wanted.get(w.lineNo) ?? 0n) + units);
      }
      if (!wanted.size) throw new InventoryInvalid({ reason: 'nothing_to_receive' });
      const given = new Map<number, bigint>();
      const mvLines = [];
      for (const l of lines) {
        const units = wanted.get(l.lineNo);
        if (units === undefined) continue;
        const dispatched = toUnits(l.quantityInStockUnit, l.itemId);
        const received = toUnits(l.receivedQuantity, l.itemId);
        if (received + units > dispatched) {
          throw new InventoryInvalid({ reason: `over_receipt:${String(l.lineNo)}` });
        }
        const total = l.dispatchedValue ?? 0n;
        const value =
          received + units === dispatched
            ? total - l.receivedValue
            : mulDivHalfEven(total, units, dispatched);
        given.set(l.lineNo, value);
        mvLines.push({
          lineNo: l.lineNo,
          itemId: l.itemId,
          quantity: fromUnits(units),
          unitId: (await trackedItem(ctx, l.itemId)).stockUnitId,
          quantityInStockUnit: fromUnits(units),
          manualValue: value,
          dimensions: l.dimensions,
        });
      }
      const mvId = input.id ?? uuidv7();
      const { row: mv, lines: inserted } = await insertMovement(
        ctx,
        {
          id: mvId,
          kind: 'transferIn',
          direction: 'in',
          // Receipts share the transfer's number on the transfer, not on each movement.
          number: null,
          status: 'draft',
          locationId: row.toLocationId,
          postingDate: input.postingDate,
          dimensions: row.dimensions,
          sourceType: 'inventory.transfer',
          sourceId: row.id,
          description: row.description,
        },
        mvLines,
      );
      const posted = await postRow(ctx, mv, inserted, {
        given,
        counterAddress: transitAddress(row.id),
        gl: (valued) => {
          const gl: GlLine[] = [];
          for (const v of valued) {
            const l = lines.find((x) => x.lineNo === v.line.lineNo);
            const from = (l?.fromAccount ?? null) as AccountRef | null;
            const counter = l?.usesTransit ? inTransit : from;
            if (!counter || refKey(counter) === refKey(v.stockAccount)) continue;
            gl.push(
              { account: v.stockAccount, amount: v.value, dimensions: v.dimensions },
              { account: counter, amount: -v.value, dimensions: v.dimensions },
            );
          }
          return Promise.resolve(gl);
        },
      });
      let complete = true;
      for (const l of lines) {
        const units = wanted.get(l.lineNo) ?? 0n;
        const value = given.get(l.lineNo) ?? 0n;
        const received = toUnits(l.receivedQuantity, l.itemId) + units;
        if (received !== toUnits(l.quantityInStockUnit, l.itemId)) complete = false;
        if (units === 0n) continue;
        await ctx.tx
          .update(transferLine)
          .set({ receivedQuantity: fromUnits(received), receivedValue: l.receivedValue + value })
          .where(and(eq(transferLine.transferId, row.id), eq(transferLine.lineNo, l.lineNo)));
      }
      await ctx.tx
        .update(transfer)
        .set({
          status: complete ? 'received' : 'partiallyReceived',
          version: row.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(transfer.id, row.id));
      const total = posted.valued.reduce((t, v) => t + v.value, 0n);
      await ctx.emit(transferReceived, {
        transferId: row.id,
        movementId: mvId,
        value: total.toString(),
      });
      const t = await load(ctx, row.id);
      return present(t.row, t.lines);
    },
  }),

  /** Writes off what is still in transit as wastage with a reason. */
  closeTransfer: defineService({
    input: z.object({
      transferId: Id,
      reasonCode: z.string().min(1).max(32),
      postingDate: IsoDate,
    }),
    output: TransferOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await load(ctx, input.transferId, true);
      if (row.status === 'closed') return present(row, lines);
      if (row.status !== 'dispatched' && row.status !== 'partiallyReceived') {
        transition(row, 'closed');
      }
      if (input.postingDate < row.postingDate) {
        throw new InventoryInvalid({ reason: 'closed_before_dispatch' });
      }
      const reason = await findReason(ctx, input.reasonCode);
      if (reason.direction === 'in') throw new InventoryInvalid({ reason: 'reason_direction' });
      const currency = await functionalCurrency(ctx);
      const from = await findLocation(ctx, row.fromLocationId);
      const gl: GlLine[] = [];
      let writtenOff = 0n;
      for (const l of lines) {
        const units =
          toUnits(l.quantityInStockUnit, l.itemId) - toUnits(l.receivedQuantity, l.itemId);
        if (units === 0n) continue;
        const value = (l.dispatchedValue ?? 0n) - l.receivedValue;
        const dims = mergeDimensions(from.dimensions, row.dimensions, l.dimensions);
        const q = qtyAsset(l.itemId);
        const transit = transitAddress(row.id);
        const wastage = flowAddress('wastage');
        await postLedger(ctx, {
          reference: `inventory:transfer:${row.id}:close:${String(l.lineNo)}`,
          date: input.postingDate,
          entries: [
            { account: transit, asset: q, amount: -units },
            { account: wastage, asset: q, amount: units, dimensions: dims },
            { account: transit, asset: currency.asset, amount: -value },
            { account: wastage, asset: currency.asset, amount: value, dimensions: dims },
          ],
          metadata: { transferId: row.id, lineNo: l.lineNo },
          locationId: row.fromLocationId,
          itemId: l.itemId,
        });
        const counter = l.usesTransit ? inTransit : ((l.fromAccount ?? null) as AccountRef | null);
        if (counter) {
          gl.push(
            {
              account: reason.account ?? { mapping: MAPPING_KEYS.wastage },
              amount: value,
              dimensions: dims,
            },
            { account: counter, amount: -value, dimensions: dims },
          );
        }
        writtenOff += value;
        await ctx.tx
          .update(transferLine)
          .set({ writtenOffValue: value })
          .where(and(eq(transferLine.transferId, row.id), eq(transferLine.lineNo, l.lineNo)));
      }
      const postedEntryId = await postJournal(ctx, {
        reference: `inventory:transfer:${row.id}:close`,
        date: input.postingDate,
        description: `Write-off on closing transfer ${row.number ?? row.id}`,
        source: { type: 'inventory.transfer', id: row.id },
        lines: gl,
      });
      await ctx.tx
        .update(transfer)
        .set({
          status: 'closed',
          closeReasonCode: input.reasonCode,
          closePostedEntryId: postedEntryId,
          version: row.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(transfer.id, row.id));
      await ctx.audit({
        action: 'inventory.transfer.closed',
        entity: { type: 'inventory.transfer', id: row.id },
        data: { reasonCode: input.reasonCode, writtenOff: writtenOff.toString() },
      });
      await ctx.emit(transferClosed, { transferId: row.id, writtenOff: writtenOff.toString() });
      const t = await load(ctx, row.id);
      return present(t.row, t.lines);
    },
  }),

  cancelTransfer: defineService({
    input: z.object({ transferId: Id }),
    output: TransferOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await load(ctx, input.transferId, true);
      if (row.status === 'cancelled') return present(row, lines);
      if (row.status !== 'draft') transition(row, 'cancelled');
      await ctx.tx
        .update(transfer)
        .set({ status: 'cancelled', version: row.version + 1, updatedAt: new Date() })
        .where(eq(transfer.id, row.id));
      const t = await load(ctx, row.id);
      return present(t.row, t.lines);
    },
  }),

  getTransfer: defineService({
    input: z.object({ transferId: Id }),
    output: TransferOutput,
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const t = await load(ctx, input.transferId);
      return present(t.row, t.lines);
    },
  }),

  listTransfers: defineService({
    input: z.object({
      locationId: Id.optional(),
      status: z.enum(TRANSFER_STATUSES).optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    output: z.array(TransferOutput),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const where: SQL[] = [eq(transfer.organizationId, ctx.organizationId)];
      if (input.status) where.push(eq(transfer.status, input.status));
      const rows = await ctx.tx
        .select()
        .from(transfer)
        .where(and(...where))
        .orderBy(desc(transfer.id))
        .limit(input.limit);
      const out = [];
      for (const r of rows) {
        if (
          input.locationId &&
          r.fromLocationId !== input.locationId &&
          r.toLocationId !== input.locationId
        ) {
          continue;
        }
        const t = await load(ctx, r.id);
        out.push(present(t.row, t.lines));
      }
      return out;
    },
  }),
};
