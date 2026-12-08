// SPDX-License-Identifier: MIT
import type { SubmissionSubject } from '@counterbook/accounting';
import { defineService, integerInput, uuidv7 } from '@counterbook/core';
import type { ServiceContext } from '@counterbook/core';
import { Decimal } from '@counterbook/core/money';
import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { AccountRefInput, findReason, resolvePurpose } from './accounts.js';
import {
  DIRECTION,
  loadLayers,
  loadMovement,
  MovementOutput,
  nextNumber,
  postedLayerEntries,
  postRow,
  present,
  spreadOverLayers,
  quantityInStockUnitOf,
  todayOf,
  trackedItem,
} from './engine.js';
import type { LayerEntry, LineRow, MovementRow } from './engine.js';
import { checkDimensions, stockLocation } from './locations.js';
import {
  InventoryInvalid,
  InventoryInvalidTransition,
  InventoryMovementNotFound,
  InventoryNoCost,
  InventoryVersionConflict,
  inventoryRevalued,
  movementHeld,
  movementReversed,
  StockBackdated,
  submissionChecksPoint,
} from './model.js';
import { postRevaluation } from './replay.js';
import { MOVEMENT_KINDS, MOVEMENT_STATUSES, movement, movementLine } from './schema.js';
import type { MovementKind } from './schema.js';
import { StockAccountResolver } from './accounts.js';
import {
  functionalCurrency,
  latestMovementDate,
  lockStock,
  mergeDimensions,
  mulDivHalfEven,
  onHandAt,
  toUnits,
  valueOf,
} from './stock.js';

export { MovementOutput, MovementLineOutput } from './engine.js';

const Id = z.uuid();
const IsoDate = z.iso.date();
const DecimalString = z
  .string()
  .regex(/^\d{1,14}(\.\d{1,12})?$/, 'a non-negative decimal with up to 12 places');
const Dimensions = z.record(z.string().min(1).max(64), z.string().min(1).max(255));
const MAX_LINES = 400;

/** Kinds a caller creates as movements; the rest come from their own documents and services. */
export const CALLER_KINDS = [
  'receipt',
  'issue',
  'return',
  'supplierReturn',
  'adjustment',
  'wastage',
] as const;

const LineInput = z.object({
  itemId: Id,
  quantity: DecimalString,
  unitId: Id.optional(),
  unitCost: DecimalString.optional(),
  value: integerInput().pipe(z.bigint().nonnegative()).optional(),
  reservationId: Id.optional(),
  dimensions: Dimensions.optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});

const MovementFields = {
  locationId: Id,
  postingDate: IsoDate,
  purpose: z.string().min(1).max(64).optional(),
  reasonCode: z.string().min(1).max(32).optional(),
  offsetAccount: AccountRefInput.optional(),
  returnedMovementId: Id.optional(),
  dimensions: Dimensions.optional(),
  description: z.string().max(2000).optional(),
  lines: z.array(LineInput).min(1).max(MAX_LINES),
  customFields: z.record(z.string(), z.unknown()).optional(),
};

type MovementInput = z.output<z.ZodObject<typeof MovementFields>>;

/** Checks the kind's own fields and returns the direction. */
async function checkKind(
  ctx: ServiceContext,
  kind: MovementKind,
  direction: 'in' | 'out' | undefined,
  input: MovementInput,
): Promise<'in' | 'out'> {
  if (!(CALLER_KINDS as readonly string[]).includes(kind)) {
    throw new InventoryInvalid({ reason: `kind_not_available:${kind}` });
  }
  const fixed = DIRECTION[kind];
  if (fixed && direction && direction !== fixed) {
    throw new InventoryInvalid({ reason: 'direction' });
  }
  const dir = fixed ?? direction;
  if (!dir) throw new InventoryInvalid({ reason: 'direction_required' });
  const needsCounter = kind === 'receipt' || kind === 'supplierReturn';
  if (needsCounter !== (input.offsetAccount !== undefined)) {
    throw new InventoryInvalid({
      reason: needsCounter ? 'offset_account_required' : 'offset_account',
    });
  }
  if (kind === 'issue') resolvePurpose(ctx, input.purpose ?? 'consumption');
  else if (input.purpose !== undefined) throw new InventoryInvalid({ reason: 'purpose' });
  const needsReason = kind === 'adjustment' || kind === 'wastage';
  if (needsReason) {
    if (!input.reasonCode) throw new InventoryInvalid({ reason: 'reason_required' });
    const r = await findReason(ctx, input.reasonCode);
    if (r.direction !== 'both' && r.direction !== dir) {
      throw new InventoryInvalid({ reason: 'reason_direction' });
    }
  } else if (input.reasonCode !== undefined) {
    throw new InventoryInvalid({ reason: 'reason_code' });
  }
  if ((kind === 'return') !== (input.returnedMovementId !== undefined)) {
    throw new InventoryInvalid({ reason: kind === 'return' ? 'return_of_required' : 'return_of' });
  }
  if (input.returnedMovementId) {
    const orig = await loadMovement(ctx, input.returnedMovementId);
    if (orig.row.kind !== 'issue' || orig.row.status !== 'posted') {
      throw new InventoryInvalid({ reason: 'return_of_not_posted_issue' });
    }
    if (orig.row.locationId !== input.locationId) {
      throw new InventoryInvalid({ reason: 'return_location' });
    }
  }
  for (const line of input.lines) {
    if (new Decimal(line.quantity).lte(0)) throw new InventoryInvalid({ reason: 'quantity' });
    const costed = line.unitCost !== undefined || line.value !== undefined;
    if (line.unitCost !== undefined && line.value !== undefined) {
      throw new InventoryInvalid({ reason: 'unit_cost_and_value' });
    }
    // Receipts carry their cost; an adjustment in may (else the current average); others never.
    if (kind === 'receipt' && !costed) throw new InventoryNoCost({ itemId: line.itemId });
    if (costed && !(kind === 'receipt' || (kind === 'adjustment' && dir === 'in'))) {
      throw new InventoryInvalid({ reason: 'cost_on_outflow' });
    }
  }
  return dir;
}

async function buildLines(
  ctx: ServiceContext,
  movementId: string,
  kind: MovementKind,
  input: MovementInput,
) {
  const out: (typeof movementLine.$inferInsert)[] = [];
  let lineNo = 0;
  for (const line of input.lines) {
    lineNo += 1;
    const info = await trackedItem(ctx, line.itemId);
    const unitId = line.unitId ?? info.stockUnitId;
    const quantityInStockUnit = await quantityInStockUnitOf(ctx, info, line.quantity, unitId);
    if (line.reservationId && kind !== 'issue') {
      throw new InventoryInvalid({ reason: 'reservation_on_kind' });
    }
    if (line.dimensions) await checkDimensions(ctx, line.dimensions);
    const { customFields } = ctx.extensionFields.parse(
      'inventory.movement_line',
      line.customFields ?? {},
    );
    out.push({
      movementId,
      lineNo,
      organizationId: ctx.organizationId,
      itemId: line.itemId,
      quantity: line.quantity,
      unitId,
      quantityInStockUnit,
      unitCost: line.unitCost ?? null,
      manualValue: line.value ?? null,
      value: null,
      reservationId: line.reservationId ?? null,
      dimensions: line.dimensions ?? {},
      customFields,
    });
  }
  return out;
}

/** An estimate for approval checks; the posted value is fixed under the locks. */
async function estimate(ctx: ServiceContext, row: MovementRow, lines: readonly LineRow[]) {
  const currency = await functionalCurrency(ctx);
  let total = 0n;
  for (const l of lines) {
    if (l.manualValue !== null) total += l.manualValue;
    else if (l.unitCost !== null)
      total += valueOf(l.quantityInStockUnit, l.unitCost, currency.precision);
    else {
      const oh = await onHandAt(ctx, row.locationId, l.itemId, currency.asset);
      const units = toUnits(l.quantityInStockUnit, l.itemId);
      if (oh.units > 0n) total += mulDivHalfEven(oh.value, units, oh.units);
    }
  }
  return { total, currency };
}

async function submit(ctx: ServiceContext, row: MovementRow, lines: readonly LineRow[]) {
  const number = row.number ?? (await nextNumber(ctx, row.kind, row.postingDate));
  const [submitted] = await ctx.tx
    .update(movement)
    .set({
      status: 'submitted',
      number,
      submittedAt: new Date(),
      version: row.version + 1,
      updatedAt: new Date(),
    })
    .where(eq(movement.id, row.id))
    .returning();
  if (!submitted) throw new InventoryMovementNotFound({ movementId: row.id });
  const { total, currency } = await estimate(ctx, submitted, lines);
  const subject: SubmissionSubject = {
    documentType: `inventory.${row.kind}`,
    documentId: row.id,
    number,
    amount: total,
    currency: currency.code,
    dimensions: submitted.dimensions,
    postingDate: submitted.postingDate,
    createdBy: submitted.createdBy,
  };
  const reason = await runSubmissionChecks(ctx, subject);
  if (reason !== undefined) {
    const [held] = await ctx.tx
      .update(movement)
      .set({ holdReason: reason, version: submitted.version + 1, updatedAt: new Date() })
      .where(eq(movement.id, row.id))
      .returning();
    await ctx.emit(movementHeld, { movementId: row.id, reason });
    return present(held ?? submitted, lines);
  }
  return (await postRow(ctx, submitted, lines)).output;
}

/** Runs `inventory.submissionChecks`; returns the first hold's reason, or undefined to proceed. */
export async function runSubmissionChecks(
  ctx: ServiceContext,
  subject: SubmissionSubject,
): Promise<string | null | undefined> {
  const holds: { id: string; reason?: string }[] = [];
  for (const check of ctx.extensions(submissionChecksPoint)) {
    if (check.documentTypes && !check.documentTypes.includes(subject.documentType)) continue;
    const decision = await check.check(ctx, subject);
    if (decision.decision === 'hold') {
      holds.push({ id: check.id, ...(decision.reason ? { reason: decision.reason } : {}) });
    }
  }
  for (const hold of holds) {
    await ctx.audit({
      action: `${subject.documentType}.held`,
      entity: { type: subject.documentType, id: subject.documentId },
      data: { check: hold.id, reason: hold.reason ?? null },
    });
  }
  if (!holds.length) return undefined;
  const first = holds[0];
  return first?.reason ?? first?.id ?? null;
}

function transition(row: MovementRow, to: string): never {
  throw new InventoryInvalidTransition({ movementId: row.id, from: row.status, to });
}

// ---------------------------------------------------------------------------------------------
// Services

export const movementServices = {
  createMovement: defineService({
    input: z.object({
      id: Id.optional(),
      kind: z.enum(MOVEMENT_KINDS),
      direction: z.enum(['in', 'out']).optional(),
      source: z
        .object({ type: z.string().min(1).max(128), id: z.string().min(1).max(128) })
        .optional(),
      ...MovementFields,
    }),
    output: MovementOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.id) {
        const [existing] = await ctx.tx.select().from(movement).where(eq(movement.id, input.id));
        if (existing) {
          if (existing.organizationId !== ctx.organizationId || existing.kind !== input.kind) {
            throw new InventoryInvalid({ reason: 'movement_id_taken' });
          }
          const m = await loadMovement(ctx, existing.id);
          return present(m.row, m.lines);
        }
      }
      await stockLocation(ctx, input.locationId);
      const direction = await checkKind(ctx, input.kind, input.direction, input);
      if (input.dimensions) await checkDimensions(ctx, input.dimensions);
      const id = input.id ?? uuidv7();
      const lines = await buildLines(ctx, id, input.kind, input);
      const { customFields } = ctx.extensionFields.parse(
        'inventory.movement',
        input.customFields ?? {},
      );
      const [row] = await ctx.tx
        .insert(movement)
        .values({
          id,
          organizationId: ctx.organizationId,
          kind: input.kind,
          direction,
          locationId: input.locationId,
          postingDate: input.postingDate,
          purpose: input.kind === 'issue' ? (input.purpose ?? 'consumption') : null,
          reasonCode: input.reasonCode ?? null,
          offsetAccount: (input.offsetAccount ?? null) as Record<string, string> | null,
          returnedMovementId: input.returnedMovementId ?? null,
          dimensions: input.dimensions ?? {},
          sourceType: input.source?.type ?? null,
          sourceId: input.source?.id ?? null,
          description: input.description ?? null,
          createdBy: ctx.actor,
          customFields,
        })
        .returning();
      if (!row) throw new InventoryInvalid({ reason: 'movement_not_saved' });
      await ctx.tx.insert(movementLine).values(lines);
      await ctx.audit({
        action: 'inventory.movement.created',
        entity: { type: 'inventory.movement', id },
        data: { kind: row.kind, lines: lines.length },
      });
      const m = await loadMovement(ctx, id);
      return present(m.row, m.lines);
    },
  }),

  updateMovement: defineService({
    input: z.object({
      movementId: Id,
      version: z.number().int(),
      direction: z.enum(['in', 'out']).optional(),
      ...MovementFields,
    }),
    output: MovementOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row } = await loadMovement(ctx, input.movementId, true);
      if (row.status !== 'draft') transition(row, 'draft');
      if (row.version !== input.version) throw new InventoryVersionConflict({ id: row.id });
      await stockLocation(ctx, input.locationId);
      const direction = await checkKind(ctx, row.kind, input.direction, input);
      if (input.dimensions) await checkDimensions(ctx, input.dimensions);
      const lines = await buildLines(ctx, row.id, row.kind, input);
      const { customFields } = ctx.extensionFields.parse(
        'inventory.movement',
        input.customFields ?? {},
      );
      await ctx.tx.delete(movementLine).where(eq(movementLine.movementId, row.id));
      await ctx.tx.insert(movementLine).values(lines);
      await ctx.tx
        .update(movement)
        .set({
          direction,
          locationId: input.locationId,
          postingDate: input.postingDate,
          purpose: row.kind === 'issue' ? (input.purpose ?? 'consumption') : null,
          reasonCode: input.reasonCode ?? null,
          offsetAccount: input.offsetAccount ?? null,
          returnedMovementId: input.returnedMovementId ?? null,
          dimensions: input.dimensions ?? {},
          description: input.description ?? null,
          holdReason: null,
          customFields,
          version: row.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(movement.id, row.id));
      await ctx.audit({
        action: 'inventory.movement.updated',
        entity: { type: 'inventory.movement', id: row.id },
        data: { version: row.version + 1 },
      });
      const m = await loadMovement(ctx, row.id);
      return present(m.row, m.lines);
    },
  }),

  postMovement: defineService({
    input: z.object({ movementId: Id }),
    output: MovementOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await loadMovement(ctx, input.movementId, true);
      if (row.status === 'posted' || row.status === 'submitted') return present(row, lines);
      if (row.status !== 'draft') transition(row, 'posted');
      return submit(ctx, row, lines);
    },
  }),

  resumeMovement: defineService({
    input: z.object({
      movementId: Id,
      outcome: z.enum(['approved', 'rejected']),
      reason: z.string().max(500).optional(),
    }),
    output: MovementOutput,
    permission: 'inventory.resume',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await loadMovement(ctx, input.movementId, true);
      if (row.status !== 'submitted')
        transition(row, input.outcome === 'approved' ? 'posted' : 'draft');
      await ctx.audit({
        action: `inventory.movement.${input.outcome}`,
        entity: { type: 'inventory.movement', id: row.id },
        data: { reason: input.reason ?? null },
      });
      if (input.outcome === 'approved') return (await postRow(ctx, row, lines)).output;
      const [draft] = await ctx.tx
        .update(movement)
        .set({
          status: 'draft',
          holdReason: input.reason ?? null,
          version: row.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(movement.id, row.id))
        .returning();
      return present(draft ?? row, lines);
    },
  }),

  cancelMovement: defineService({
    input: z.object({ movementId: Id, reason: z.string().max(500).optional() }),
    output: MovementOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const { row, lines } = await loadMovement(ctx, input.movementId, true);
      if (row.status === 'cancelled') return present(row, lines);
      if (row.status !== 'draft' && row.status !== 'submitted') transition(row, 'cancelled');
      const [cancelled] = await ctx.tx
        .update(movement)
        .set({ status: 'cancelled', version: row.version + 1, updatedAt: new Date() })
        .where(eq(movement.id, row.id))
        .returning();
      await ctx.audit({
        action: 'inventory.movement.cancelled',
        entity: { type: 'inventory.movement', id: row.id },
        data: { reason: input.reason ?? null },
      });
      return present(cancelled ?? row, lines);
    },
  }),

  reverseMovement: defineService({
    input: z.object({
      movementId: Id,
      id: Id.optional(),
      postingDate: IsoDate.optional(),
      description: z.string().max(2000).optional(),
    }),
    output: MovementOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      const orig = await loadMovement(ctx, input.movementId, true);
      const [already] = await ctx.tx
        .select({ id: movement.id })
        .from(movement)
        .where(
          and(
            eq(movement.organizationId, ctx.organizationId),
            eq(movement.reversalOfId, orig.row.id),
          ),
        );
      if (already) {
        const m = await loadMovement(ctx, already.id);
        return present(m.row, m.lines);
      }
      if (orig.row.status !== 'posted') transition(orig.row, 'reversed');
      if (orig.row.reversalOfId) throw new InventoryInvalid({ reason: 'reverse_reversal' });
      if (['revaluation', 'transferOut', 'transferIn'].includes(orig.row.kind)) {
        throw new InventoryInvalid({ reason: `reverse_kind:${orig.row.kind}` });
      }
      if (orig.row.kind === 'issue') {
        const [returned] = await ctx.tx
          .select({ id: movement.id })
          .from(movement)
          .where(
            and(
              eq(movement.returnedMovementId, orig.row.id),
              eq(movement.direction, 'in'),
              inArray(movement.status, ['draft', 'submitted', 'posted']),
            ),
          )
          .limit(1);
        if (returned) throw new InventoryInvalid({ reason: 'issue_has_returns' });
      }
      const id = input.id ?? uuidv7();
      const postingDate = input.postingDate ?? (await todayOf(ctx));
      const number = await nextNumber(ctx, orig.row.kind, postingDate);
      const [row] = await ctx.tx
        .insert(movement)
        .values({
          id,
          organizationId: ctx.organizationId,
          kind: orig.row.kind,
          direction: orig.row.direction === 'in' ? 'out' : 'in',
          number,
          status: 'draft',
          locationId: orig.row.locationId,
          postingDate,
          purpose: orig.row.purpose,
          reasonCode: orig.row.reasonCode,
          offsetAccount: orig.row.offsetAccount,
          returnedMovementId: orig.row.returnedMovementId,
          reversalOfId: orig.row.id,
          dimensions: orig.row.dimensions,
          sourceType: orig.row.sourceType,
          sourceId: orig.row.sourceId,
          description: input.description ?? `Reversal of ${orig.row.number ?? orig.row.id}`,
          createdBy: ctx.actor,
          submittedAt: new Date(),
        })
        .returning();
      if (!row) throw new InventoryInvalid({ reason: 'movement_not_saved' });
      const given = new Map<number, bigint>();
      await ctx.tx.insert(movementLine).values(
        orig.lines.map((l) => {
          const value = l.value ?? 0n;
          given.set(l.lineNo, value < 0n ? -value : value);
          return {
            movementId: id,
            lineNo: l.lineNo,
            organizationId: ctx.organizationId,
            itemId: l.itemId,
            quantity: l.quantity,
            unitId: l.unitId,
            quantityInStockUnit: l.quantityInStockUnit,
            unitCost: l.unitCost,
            manualValue: value < 0n ? -value : value,
            value: null,
            dimensions: l.dimensions,
            customFields: l.customFields,
          };
        }),
      );
      const lines = await ctx.tx
        .select()
        .from(movementLine)
        .where(eq(movementLine.movementId, id))
        .orderBy(asc(movementLine.lineNo));
      // A FIFO line goes back into, or out of, the very layers the original touched.
      const currency = await functionalCurrency(ctx);
      const layerEntries = new Map<number, LayerEntry[]>();
      for (const l of orig.lines) {
        const entries = await postedLayerEntries(ctx, orig.row.id, l.lineNo, currency.asset);
        if (entries.length) {
          layerEntries.set(
            l.lineNo,
            entries.map((e) => ({ layerId: e.layerId, units: -e.units, value: -e.value })),
          );
        }
      }
      const { output: out } = await postRow(ctx, row, lines, {
        basis: orig.row,
        given,
        layerEntries,
      });
      await ctx.tx
        .update(movement)
        .set({ status: 'reversed', version: orig.row.version + 1, updatedAt: new Date() })
        .where(eq(movement.id, orig.row.id));
      await ctx.audit({
        action: 'inventory.movement.reversed',
        entity: { type: 'inventory.movement', id: orig.row.id },
        data: { reversalId: id },
      });
      await ctx.emit(movementReversed, { movementId: orig.row.id, reversalId: id });
      return out;
    },
  }),

  /**
   * Sets the value of items at a location: value only, against the
   * caller's account. FIFO spreads the change over the open layers by quantity.
   */
  revalue: defineService({
    input: z.object({
      id: Id.optional(),
      locationId: Id,
      postingDate: IsoDate,
      offsetAccount: AccountRefInput,
      description: z.string().max(2000).optional(),
      dimensions: Dimensions.optional(),
      lines: z
        .array(z.object({ itemId: Id, value: integerInput().pipe(z.bigint().nonnegative()) }))
        .min(1)
        .max(MAX_LINES),
    }),
    output: MovementOutput,
    permission: 'inventory.write',
    kind: 'mutation',
    async handler(input, ctx) {
      if (input.id) {
        const [existing] = await ctx.tx.select().from(movement).where(eq(movement.id, input.id));
        if (existing) {
          if (existing.organizationId !== ctx.organizationId || existing.kind !== 'revaluation') {
            throw new InventoryInvalid({ reason: 'movement_id_taken' });
          }
          const m = await loadMovement(ctx, existing.id);
          return present(m.row, m.lines);
        }
      }
      const location = await stockLocation(ctx, input.locationId);
      if (input.dimensions) await checkDimensions(ctx, input.dimensions);
      const currency = await functionalCurrency(ctx);
      const itemIds = [...new Set(input.lines.map((l) => l.itemId))].sort();
      if (itemIds.length !== input.lines.length) {
        throw new InventoryInvalid({ reason: 'duplicate_item' });
      }
      for (const itemId of itemIds) await lockStock(ctx, input.locationId, itemId);
      const resolver = new StockAccountResolver(ctx);
      const dims = mergeDimensions(location.dimensions, input.dimensions);
      const items = [];
      const gl = [];
      for (const line of input.lines) {
        const info = await trackedItem(ctx, line.itemId);
        const latest = await latestMovementDate(ctx, input.locationId, line.itemId);
        if (latest && input.postingDate < latest) {
          throw new StockBackdated({ locationId: input.locationId, itemId: line.itemId, latest });
        }
        const oh = await onHandAt(ctx, input.locationId, line.itemId, currency.asset);
        if (oh.units === 0n) throw new InventoryInvalid({ reason: 'nothing_to_revalue' });
        const delta = line.value - oh.value;
        const layers =
          info.method === 'fifo'
            ? spreadOverLayers(
                await loadLayers(ctx, input.locationId, line.itemId, currency.asset),
                delta,
              )
            : [];
        items.push({ itemId: line.itemId, delta, layers, dimensions: dims });
        const account = await resolver.resolve(line.itemId, info.categoryId, input.locationId);
        gl.push(
          { account, amount: delta, dimensions: dims },
          { account: input.offsetAccount, amount: -delta, dimensions: dims },
        );
      }
      const row = await postRevaluation(ctx, {
        ...(input.id ? { id: input.id } : {}),
        locationId: input.locationId,
        date: input.postingDate,
        source: null,
        description: input.description ?? null,
        offsetAccount: input.offsetAccount,
        items,
        gl,
      });
      const total = items.reduce((t, i) => t + i.delta, 0n);
      await ctx.emit(inventoryRevalued, {
        movementId: row.id,
        locationId: input.locationId,
        value: total.toString(),
      });
      const m = await loadMovement(ctx, row.id);
      return present(m.row, m.lines);
    },
  }),

  getMovement: defineService({
    input: z.object({ movementId: Id }),
    output: MovementOutput,
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const m = await loadMovement(ctx, input.movementId);
      return present(m.row, m.lines);
    },
  }),

  listMovements: defineService({
    input: z.object({
      locationId: Id.optional(),
      kind: z.enum(MOVEMENT_KINDS).optional(),
      status: z.enum(MOVEMENT_STATUSES).optional(),
      source: z.object({ type: z.string(), id: z.string() }).optional(),
      limit: z.number().int().min(1).max(500).default(100),
      before: Id.optional(),
    }),
    output: z.array(MovementOutput),
    permission: 'inventory.read',
    kind: 'query',
    async handler(input, ctx) {
      const where: SQL[] = [eq(movement.organizationId, ctx.organizationId)];
      if (input.locationId) where.push(eq(movement.locationId, input.locationId));
      if (input.kind) where.push(eq(movement.kind, input.kind));
      if (input.status) where.push(eq(movement.status, input.status));
      if (input.source) {
        where.push(
          eq(movement.sourceType, input.source.type),
          eq(movement.sourceId, input.source.id),
        );
      }
      if (input.before) where.push(lt(movement.id, input.before));
      const rows = await ctx.tx
        .select()
        .from(movement)
        .where(and(...where))
        .orderBy(desc(movement.id))
        .limit(input.limit);
      if (!rows.length) return [];
      const lines = await ctx.tx
        .select()
        .from(movementLine)
        .where(
          inArray(
            movementLine.movementId,
            rows.map((r) => r.id),
          ),
        )
        .orderBy(asc(movementLine.lineNo));
      return rows.map((r) =>
        present(
          r,
          lines.filter((l) => l.movementId === r.id),
        ),
      );
    },
  }),
};

/** Whether any movement line names the item (`item.referenceChecks`). */
export async function itemReferenced(ctx: ServiceContext, itemId: string): Promise<boolean> {
  const [row] = await ctx.tx
    .select({ id: movementLine.movementId })
    .from(movementLine)
    .where(
      and(eq(movementLine.organizationId, ctx.organizationId), eq(movementLine.itemId, itemId)),
    )
    .limit(1);
  return row !== undefined;
}
