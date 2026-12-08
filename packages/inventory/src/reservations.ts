// SPDX-License-Identifier: MIT
/** Reservations as stock-book holds. */
import { dateInput, defineService, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { LedgerBoundsExceeded, ledgerRef } from '@counterbook/ledger';
import { and, asc, eq } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { quantityInStockUnitOf, todayOf, trackedItem } from './engine.js';
import type { MovementRow } from './engine.js';
import { stockLocation } from './locations.js';
import { InventoryInsufficientStock, InventoryInvalid } from './model.js';
import { reservation, RESERVATION_STATUSES } from './schema.js';
import {
  fromUnits,
  locAddress,
  lockStock,
  qtyAsset,
  reservedAddress,
  STOCK_BOOK,
  toUnits,
} from './stock.js';

const Id = z.uuid();

export const ReservationOutput = z.object({
  id: z.string(),
  locationId: z.string(),
  itemId: z.string(),
  quantity: z.string(),
  remaining: z.string(),
  status: z.enum([...RESERVATION_STATUSES, 'expired']),
  expiresAt: z.date().nullable(),
  source: z.object({ type: z.string(), id: z.string() }).nullable(),
});
export type ReservationOutput = z.output<typeof ReservationOutput>;

type ReservationRow = typeof reservation.$inferSelect;

async function present(ctx: ServiceContext, row: ReservationRow): Promise<ReservationOutput> {
  let status: ReservationOutput['status'] = row.status;
  if (row.status === 'active' && row.holdId) {
    const hold = await ctx.plugin(ledgerRef).getHold({ id: row.holdId });
    if (hold && hold.status !== 'pending') status = 'expired';
    else if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) status = 'expired';
  }
  return {
    id: row.id,
    locationId: row.locationId,
    itemId: row.itemId,
    quantity: new Decimal(row.quantity).toFixed(6),
    remaining: new Decimal(row.remaining).toFixed(6),
    status,
    expiresAt: row.expiresAt,
    source: row.sourceType && row.sourceId ? { type: row.sourceType, id: row.sourceId } : null,
  };
}

async function load(ctx: ServiceContext, id: string, lock = false): Promise<ReservationRow> {
  const q = ctx.tx
    .select()
    .from(reservation)
    .where(and(eq(reservation.organizationId, ctx.organizationId), eq(reservation.id, id)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new InventoryInvalid({ reason: `reservation_not_found:${id}` });
  return row;
}

async function placeHold(
  ctx: ServiceContext,
  row: Pick<ReservationRow, 'id' | 'locationId' | 'itemId' | 'expiresAt'>,
  generation: number,
  units: bigint,
  date: string,
): Promise<string> {
  const q = qtyAsset(row.itemId);
  try {
    const hold = await ctx.plugin(ledgerRef).hold({
      book: STOCK_BOOK,
      reference: `inventory:reservation:${row.id}:${String(generation)}`,
      effectiveDate: date,
      entries: [
        { account: locAddress(row.locationId, row.itemId), asset: q, amount: -units },
        { account: reservedAddress(row.id), asset: q, amount: units },
      ],
      metadata: { reservationId: row.id },
      ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    });
    return hold.id;
  } catch (err) {
    if (LedgerBoundsExceeded.is(err)) {
      throw new InventoryInsufficientStock(
        { locationId: row.locationId, itemId: row.itemId },
        { cause: err },
      );
    }
    throw err;
  }
}

/** Voids a pending hold; an expired or committed one is left alone. Returns whether it voided. */
async function voidIfPending(ctx: ServiceContext, row: ReservationRow): Promise<boolean> {
  if (!row.holdId) return false;
  const ledger = ctx.plugin(ledgerRef);
  const hold = await ledger.getHold({ id: row.holdId });
  if (hold?.status !== 'pending') return false;
  await ledger.voidHold({
    holdId: row.holdId,
    reference: `inventory:reservation:${row.id}:${String(row.generation)}:void`,
  });
  return true;
}

/**
 * Fulfils a reservation with `units` of an issue or transfer line: voids the
 * hold and holds what remains, in the movement's transaction.
 */
export async function fulfilReservation(
  ctx: ServiceContext,
  reservationId: string,
  mv: MovementRow,
  itemId: string,
  units: bigint,
) {
  const row = await load(ctx, reservationId, true);
  if (row.locationId !== mv.locationId || row.itemId !== itemId) {
    throw new InventoryInvalid({ reason: 'reservation_mismatch' });
  }
  if (row.status !== 'active') throw new InventoryInvalid({ reason: 'reservation_not_active' });
  const remaining = toUnits(row.remaining, itemId);
  const pending = await voidIfPending(ctx, row);
  const left = pending && units < remaining ? remaining - units : 0n;
  const generation = row.generation + 1;
  const holdId = left > 0n ? await placeHold(ctx, row, generation, left, mv.postingDate) : null;
  await ctx.tx
    .update(reservation)
    .set({
      remaining: fromUnits(left),
      status: left > 0n ? 'active' : pending ? 'fulfilled' : 'released',
      holdId,
      generation,
      updatedAt: new Date(),
    })
    .where(eq(reservation.id, row.id));
}

export const reservationServices = {
  reserve: defineService({
    input: z.object({
      id: Id.optional(),
      locationId: Id,
      itemId: Id,
      quantity: z.string().regex(/^\d{1,14}(\.\d{1,12})?$/),
      unitId: Id.optional(),
      expiresAt: dateInput().optional(),
      source: z
        .object({ type: z.string().min(1).max(128), id: z.string().min(1).max(128) })
        .optional(),
    }),
    output: ReservationOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.id) {
        const [existing] = await ctx.tx
          .select()
          .from(reservation)
          .where(eq(reservation.id, input.id));
        if (existing) {
          if (existing.organizationId !== ctx.organizationId || existing.itemId !== input.itemId) {
            throw new InventoryInvalid({ reason: 'reservation_id_taken' });
          }
          return present(ctx, existing);
        }
      }
      await stockLocation(ctx, input.locationId);
      const info = await trackedItem(ctx, input.itemId);
      const qty = await quantityInStockUnitOf(
        ctx,
        info,
        input.quantity,
        input.unitId ?? info.stockUnitId,
      );
      await lockStock(ctx, input.locationId, input.itemId);
      const id = input.id ?? uuidv7();
      const base = {
        id,
        locationId: input.locationId,
        itemId: input.itemId,
        expiresAt: input.expiresAt ?? null,
      };
      const holdId = await placeHold(ctx, base, 1, toUnits(qty, input.itemId), await todayOf(ctx));
      const [row] = await ctx.tx
        .insert(reservation)
        .values({
          ...base,
          organizationId: ctx.organizationId,
          quantity: qty,
          remaining: qty,
          holdId,
          sourceType: input.source?.type ?? null,
          sourceId: input.source?.id ?? null,
          createdBy: ctx.actor,
        })
        .returning();
      if (!row) throw new InventoryInvalid({ reason: 'reservation_not_saved' });
      await ctx.audit({
        action: 'inventory.reservation.created',
        entity: { type: 'inventory.reservation', id },
        data: { quantity: qty },
      });
      return present(ctx, row);
    },
  }),

  releaseReservation: defineService({
    input: z.object({ reservationId: Id }),
    output: ReservationOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const row = await load(ctx, input.reservationId, true);
      if (row.status !== 'active') return present(ctx, row);
      await lockStock(ctx, row.locationId, row.itemId);
      await voidIfPending(ctx, row);
      const [released] = await ctx.tx
        .update(reservation)
        .set({ status: 'released', remaining: '0', holdId: null, updatedAt: new Date() })
        .where(eq(reservation.id, row.id))
        .returning();
      await ctx.audit({
        action: 'inventory.reservation.released',
        entity: { type: 'inventory.reservation', id: row.id },
        data: {},
      });
      return present(ctx, released ?? row);
    },
  }),

  getReservation: defineService({
    input: z.object({ reservationId: Id }),
    output: ReservationOutput,
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      return present(ctx, await load(ctx, input.reservationId));
    },
  }),

  listReservations: defineService({
    input: z.object({
      locationId: Id.optional(),
      itemId: Id.optional(),
      source: z.object({ type: z.string(), id: z.string() }).optional(),
    }),
    output: z.array(ReservationOutput),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const where: SQL[] = [eq(reservation.organizationId, ctx.organizationId)];
      if (input.locationId) where.push(eq(reservation.locationId, input.locationId));
      if (input.itemId) where.push(eq(reservation.itemId, input.itemId));
      if (input.source) {
        where.push(
          eq(reservation.sourceType, input.source.type),
          eq(reservation.sourceId, input.source.id),
        );
      }
      const rows = await ctx.tx
        .select()
        .from(reservation)
        .where(and(...where))
        .orderBy(asc(reservation.id))
        .limit(500);
      return Promise.all(rows.map((r) => present(ctx, r)));
    },
  }),
};
